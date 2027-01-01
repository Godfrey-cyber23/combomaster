const path = require('node:path');
const fs = require('node:fs/promises');
const express = require('express');
const {
  allocateId,
  getCollection,
  getDocument,
  getFirestore,
  listDocuments
} = require('../firestore');
const { requireAuth, requireRole } = require('../middleware/auth');
const config = require('../config');
const { attachUpload, cleanupUpload, privateDownloadUrl, publicUploadFields, trackUpload } = require('../services/cloudinary-uploads');
const { createUploadMiddleware } = require('../services/upload-policy');
const { clearChatForUser } = require('../services/chat-cleanup');
const {
  notifyUserSafely,
  registerNotificationRoutes
} = require('../services/notifications');
const {
  BILLING_PERIODS,
  addBillingPeriod,
  ensureDefaultPlans,
  getPlan,
  validatePlan
} = require('../services/subscriptions');

const router = express.Router();
router.use(requireAuth, requireRole('admin'));

/* ═══════════════════════════════════════════════════════
   CLIENT NAME NORMALIZATION
   ═══════════════════════════════════════════════════════ */

function formatPersonName(value) {
  if (typeof value !== 'string') return '';

  return value
    .trim()
    .replace(/\s+/g, ' ')
    .split(' ')
    .map(word =>
      word
        .split(/([-'])/)
        .map(part => {
          if (part === '-' || part === "'") return part;
          return part
            ? part.charAt(0).toUpperCase() + part.slice(1).toLowerCase()
            : '';
        })
        .join('')
    )
    .join(' ');
}

function getPersonFullName(user = {}, profile = {}) {
  const fullName =
    profile.full_name ||
    profile.fullName ||
    profile.name ||
    user.full_name ||
    user.fullName ||
    user.name ||
    [
      user.first_name || user.firstName || profile.first_name || profile.firstName,
      user.last_name || user.lastName || profile.last_name || profile.lastName
    ].filter(Boolean).join(' ');

  return formatPersonName(fullName) || 'Unknown client';
}

/* ═══════════════════════════════════════════════════════
   TIMESTAMP NORMALIZATION
   ═══════════════════════════════════════════════════════ */
const TIMESTAMP_FIELDS = [
  'recorded_at', 'logged_at', 'completed_at',
  'requested_at', 'created_at', 'updated_at',
  'cancelled_at', 'approved_at', 'declined_at'
];

function normalizeTimestamps(row) {
  if (!row || typeof row !== 'object') return row;
  const out = { ...row };
  for (const key of TIMESTAMP_FIELDS) {
    const v = out[key];
    if (!v) continue;
    if (typeof v === 'string') continue;
    if (v instanceof Date) { out[key] = v.toISOString(); continue; }
    if (typeof v.toDate === 'function') out[key] = v.toDate().toISOString();
    else if (typeof v._seconds === 'number') out[key] = new Date(v._seconds * 1000).toISOString();
    else if (typeof v.seconds === 'number') out[key] = new Date(v.seconds * 1000).toISOString();
  }
  return out;
}

const normalizeArray = (rows) => Array.isArray(rows) ? rows.map(normalizeTimestamps) : [];

const parseTimestamp = (value) => {
  if (!value) return null;
  if (value instanceof Date) return value;
  if (typeof value.toDate === 'function') return value.toDate();
  if (typeof value._seconds === 'number') return new Date(value._seconds * 1000);
  if (typeof value.seconds === 'number') return new Date(value.seconds * 1000);
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
};

/* ═══════════════════════════════════════════════════════
   FILE UPLOADS (attachments)
   ═══════════════════════════════════════════════════════ */
const uploadsDir = path.resolve(config.uploadDirectory || path.join(__dirname, '../../../storage/uploads'), 'messages');
const chatUpload = createUploadMiddleware('chat-attachment');

/* ═══════════════════════════════════════════════════════
   IN-MEMORY TYPING STATE
   ═══════════════════════════════════════════════════════ */
const typingState = new Map();
const TYPING_TTL_MS = 5000;

function markTyping(userId, coachId) {
  typingState.set(Number(userId), {
    coachId,
    until: Date.now() + TYPING_TTL_MS
  });
}

function isTyping(userId) {
  const entry = typingState.get(Number(userId));
  if (!entry) return false;
  if (entry.until < Date.now()) {
    typingState.delete(Number(userId));
    return false;
  }
  return true;
}

/* ═══════════════════════════════════════════════════════
   PROGRAM SEED
   ═══════════════════════════════════════════════════════ */
const defaultPrograms = [
  { name: 'Fat Loss Blueprint', description: 'Nutrition and training for sustainable fat loss.', duration_weeks: 12 },
  { name: 'Muscle Gain System', description: 'A progressive hypertrophy-focused training program.', duration_weeks: 16 },
  { name: 'Competition Prep', description: 'Structured preparation for physique competition.', duration_weeks: 12 }
];

async function seedPrograms() {
  const db = getFirestore();
  const markerRef = getDocument('_system', 'default_programs_seeded');
  await db.runTransaction(async (transaction) => {
    const marker = await transaction.get(markerRef);
    if (marker.exists) return;
    const counterRef = getDocument('_counters', 'coaching_programs');
    const counter = await transaction.get(counterRef);
    let id = counter.exists ? Number(counter.get('value')) : 0;
    defaultPrograms.forEach((program) => {
      id += 1;
      transaction.create(getDocument('coaching_programs', id), {
        id, ...program, is_active: true, created_at: new Date(), updated_at: new Date()
      });
    });
    transaction.set(counterRef, { value: id });
    transaction.create(markerRef, { initialized_at: new Date() });
  });
}

/* ═══════════════════════════════════════════════════════
   DASHBOARD — range-aware, delta-aware, richer
   ═══════════════════════════════════════════════════════ */
router.get('/dashboard', async (request, response) => {
  const now = Date.now();

  const requested = Number(request.query.range);
  const rangeDays = [7, 30, 90, 365].includes(requested) ? requested : 30;
  const rangeMs = rangeDays * 86_400_000;
  const rangeStart = now - rangeMs;
  const prevRangeStart = now - 2 * rangeMs;

  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);

  const [users, bookings, orders, messages] = await Promise.all([
    listDocuments('users', { filters: [['role', '==', 'client']], limit: 5000 }),
    listDocuments('bookings', { orderBy: [['requested_at', 'desc']], limit: 1000 }),
    listDocuments('shop_orders', { orderBy: [['created_at', 'desc']], limit: 5000 }),
    listDocuments('messages', { orderBy: [['created_at', 'desc']], limit: 1000 })
  ]);

  const completedOrders = orders.filter(
    (o) => String(o.status).toLowerCase() === 'successful'
  );
  const orderAmount = (o) => Number(o.amount) || 0;
  const orderTime = (o) => {
    const t = parseTimestamp(o.created_at);
    return t ? t.getTime() : 0;
  };

  const revenueCurrent = completedOrders
    .filter((o) => orderTime(o) >= rangeStart)
    .reduce((s, o) => s + orderAmount(o), 0);

  const revenuePrev = completedOrders
    .filter((o) => {
      const t = orderTime(o);
      return t >= prevRangeStart && t < rangeStart;
    })
    .reduce((s, o) => s + orderAmount(o), 0);

  const pctDelta = (curr, prev) => {
    if (prev === 0) return curr === 0 ? null : 100;
    return Math.round(((curr - prev) / prev) * 1000) / 10;
  };

  const upcomingBookings = bookings.filter((b) => {
    const t = parseTimestamp(b.requested_at);
    return b.status === 'approved' && t && t.getTime() > now;
  });

  const bucketDays =
    rangeDays <= 7 ? 1 :
      rangeDays <= 30 ? 7 :
        rangeDays <= 90 ? 14 :
          30;
  const bucketCount = Math.max(1, Math.round(rangeDays / bucketDays));
  const bucketMs = bucketDays * 86_400_000;
  const revenueSeries = [];
  const revenueLabels = [];

  for (let i = bucketCount - 1; i >= 0; i--) {
    const start = now - (i + 1) * bucketMs;
    const end = now - i * bucketMs;
    const total = completedOrders
      .filter((o) => {
        const t = orderTime(o);
        return t >= start && t < end;
      })
      .reduce((s, o) => s + orderAmount(o), 0);

    revenueSeries.push(total);

    const d = new Date(start);
    if (bucketDays === 1) {
      revenueLabels.push(
        d.toLocaleDateString(undefined, { weekday: 'short' })
      );
    } else if (bucketDays === 7) {
      revenueLabels.push(
        'W' + d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
      );
    } else if (bucketDays === 14) {
      revenueLabels.push(
        d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
      );
    } else {
      revenueLabels.push(
        d.toLocaleDateString(undefined, { month: 'short', year: '2-digit' })
      );
    }
  }

  const ordersCurrent = completedOrders.filter((o) => orderTime(o) >= rangeStart).length;
  const ordersPrev = completedOrders.filter((o) => {
    const t = orderTime(o);
    return t >= prevRangeStart && t < rangeStart;
  }).length;

  const newClientsCurrent = users.filter((u) => {
    const t = parseTimestamp(u.created_at);
    return t && t.getTime() >= rangeStart;
  }).length;
  const newClientsPrev = users.filter((u) => {
    const t = parseTimestamp(u.created_at);
    return t && t.getTime() >= prevRangeStart && t.getTime() < rangeStart;
  }).length;

  const bookingsCurrent = bookings.filter((b) => {
    const t = parseTimestamp(b.requested_at);
    return t && t.getTime() >= rangeStart;
  }).length;
  const bookingsPrev = bookings.filter((b) => {
    const t = parseTimestamp(b.requested_at);
    return t && t.getTime() >= prevRangeStart && t.getTime() < rangeStart;
  }).length;

  const userMap = Object.fromEntries(users.map((u) => [Number(u.id), u]));

  const recentBookings = bookings.slice(0, 6).map((b) => {
    const user = userMap[Number(b.user_id)] || {};
    return {
      ...normalizeTimestamps(b),
      clientName: getPersonFullName(user),
      clientEmail: user.email || ''
    };
  });

  const feed = [];

  bookings.slice(0, 8).forEach((b) => {
    const t = parseTimestamp(b.requested_at);
    feed.push({
      id: `bk-${b.id}`,
      type: 'booking',
      icon: 'calendar',
      title: `Booking ${b.status || 'pending'}: ${getPersonFullName(
        userMap[Number(b.user_id)] || {}
      )}`,
      sub: b.service || '',
      section: 'bookings',
      when: t ? t.toISOString() : null,
      timestamp: t ? t.getTime() : 0
    });
  });

  users.slice(0, 6).forEach((u) => {
    const t = parseTimestamp(u.updated_at || u.created_at);
    if (!t) return;
    feed.push({
      id: `user-${u.id}`,
      type: 'client',
      icon: 'user-check',
      title: `${getPersonFullName(u)} joined`,
      sub: u.email || '',
      section: 'clients',
      when: t.toISOString(),
      timestamp: t.getTime()
    });
  });

  feed.sort((a, b) => b.timestamp - a.timestamp);

  response.json({
    range: {
      days: rangeDays,
      bucket_days: bucketDays,
      labels: revenueLabels
    },
    stats: {
      clients: users.length,
      activeClients: users.length,
      joinedToday: users.filter((u) => {
        const t = parseTimestamp(u.created_at);
        return t && t.getTime() >= startOfDay.getTime();
      }).length,
      bookings: bookings.length,
      pendingBookings: bookings.filter((b) => b.status === 'pending').length,
      upcomingBookings: upcomingBookings.length,
      completedOrders: completedOrders.length,
      messagesToday: messages.filter((m) => {
        const t = parseTimestamp(m.created_at);
        return t && t.getTime() >= startOfDay.getTime();
      }).length,
      totalRevenue: revenueCurrent,
      totalRevenuePrev: revenuePrev,

      newClientsInRange: newClientsCurrent,
      newBookingsInRange: bookingsCurrent,
      ordersInRange: ordersCurrent,

      revenueDeltaPct: pctDelta(revenueCurrent, revenuePrev),
      clientsDeltaPct: pctDelta(newClientsCurrent, newClientsPrev),
      ordersDeltaPct: pctDelta(ordersCurrent, ordersPrev),
      bookingsDeltaPct: pctDelta(bookingsCurrent, bookingsPrev)
    },
    revenueSeries,
    revenueLabels,
    recentBookings,
    activityFeed: feed.slice(0, 8)
  });
});

/* ═══════════════════════════════════════════════════════
   MESSAGES — clear a client thread (admin side only)
   ═══════════════════════════════════════════════════════ */
router.delete('/messages/:userId', async (request, response) => {
  const userId = Number(request.params.userId);
  if (!userId) return response.status(400).json({ error: 'Invalid user' });
  const result = await clearChatForUser(userId);
  response.json({ cleared: true, count: result.messages, attachments: result.attachments });
});

/* ═══════════════════════════════════════════════════════
   MESSAGES — mark a client thread as read
   ═══════════════════════════════════════════════════════ */
router.post('/messages/:userId/read', async (request, response) => {
  const userId = Number(request.params.userId);
  if (!userId) return response.status(400).json({ error: 'Invalid user' });

  const msgs = await listDocuments('messages', {
    filters: [['user_id', '==', userId]],
    limit: 2000
  });

  const coachId = Number(request.auth.sub);
  const now = new Date();
  const batch = getCollection('messages').firestore.batch();
  let updated = 0;

  msgs.forEach(m => {
    if (Number(m.sender_id) === coachId) return;
    if (m.read_at) return;
    batch.set(getDocument('messages', m.id), {
      read_at: now,
      updated_at: now
    }, { merge: true });
    updated++;
  });

  await batch.commit();
  response.json({ marked: updated });
});

/* ═══════════════════════════════════════════════════════
   CLIENTS — with ?q= search
   ═══════════════════════════════════════════════════════ */
router.get('/clients', async (request, response) => {
  const users = await listDocuments('users', {
    filters: [['role', '==', 'client']],
    orderBy: [['created_at', 'desc']],
    limit: 500
  });

  const activeUsers = users.filter(u => !u.deleted_at);

  let clients = await Promise.all(activeUsers.map(async (user) => {
    const [profileSnap, latestProgress, latestWorkout, latestMeal, pendingCount] = await Promise.all([
      getDocument('client_profiles', user.id).get(),
      getCollection('progress_entries').where('user_id', '==', user.id).orderBy('recorded_at', 'desc').limit(1).get(),
      getCollection('workout_logs').where('user_id', '==', user.id).orderBy('completed_at', 'desc').limit(1).get(),
      getCollection('meal_logs').where('user_id', '==', user.id).orderBy('logged_at', 'desc').limit(1).get(),
      getCollection('bookings').where('user_id', '==', user.id).where('status', '==', 'pending').count().get()
    ]);

    const candidates = [
      !latestProgress.empty ? latestProgress.docs[0].get('recorded_at') : null,
      !latestWorkout.empty ? latestWorkout.docs[0].get('completed_at') : null,
      !latestMeal.empty ? latestMeal.docs[0].get('logged_at') : null
    ].map(parseTimestamp).filter(Boolean);

    const lastActivity = candidates.length
      ? candidates.sort((a, b) => b.getTime() - a.getTime())[0]
      : null;

    const profile = profileSnap.exists ? profileSnap.data() : {};

    return {
      id: user.id,
      name: getPersonFullName(user, profile),
      email: user.email || '',
      created_at: normalizeTimestamps({ created_at: user.created_at }).created_at,
      goal: profileSnap.exists ? profileSnap.get('goal') || null : null,
      height_cm: profileSnap.exists ? profileSnap.get('height_cm') ?? null : null,
      latestWeightKg: !latestProgress.empty ? latestProgress.docs[0].get('weight_kg') : null,
      lastActivity: lastActivity ? lastActivity.toISOString() : null,
      pending_bookings: pendingCount.data().count
    };
  }));

  const q = String(request.query.q || '').trim().toLowerCase();
  if (q) {
    clients = clients.filter(c =>
      c.name.toLowerCase().includes(q) || c.email.toLowerCase().includes(q)
    );
  }

  response.json({ clients, total: clients.length });
});

router.get('/clients/:id/avatar', async (request, response) => {
  if (!/^\d+$/.test(request.params.id)) return response.status(404).end();
  const [user, profile] = await Promise.all([
    getDocument('users', request.params.id).get(),
    getDocument('client_profiles', request.params.id).get()
  ]);
  if (!user.exists || user.get('role') !== 'client' || user.get('deleted_at') ||
      !profile.exists || !profile.get('avatar_asset_id')) return response.status(404).end();
  const asset = await getDocument('uploaded_assets', profile.get('avatar_asset_id')).get();
  if (!asset.exists) return response.status(404).end();
  response.setHeader('Cache-Control', 'private, no-store');
  response.redirect(302, privateDownloadUrl(asset.data()));
});

router.get('/clients/:id/progress/:progressId/photo', async (request, response) => {
  if (!/^\d+$/.test(request.params.id) || !/^\d+$/.test(request.params.progressId)) return response.status(404).end();
  const [user, progress] = await Promise.all([
    getDocument('users', request.params.id).get(),
    getDocument('progress_entries', request.params.progressId).get()
  ]);
  if (!user.exists || user.get('role') !== 'client' || user.get('deleted_at') ||
      !progress.exists || Number(progress.get('user_id')) !== Number(request.params.id) ||
      !progress.get('photo_asset_id')) return response.status(404).end();
  const asset = await getDocument('uploaded_assets', progress.get('photo_asset_id')).get();
  if (!asset.exists) return response.status(404).end();
  response.setHeader('Cache-Control', 'private, no-store');
  response.redirect(302, privateDownloadUrl(asset.data()));
});

/* ═══════════════════════════════════════════════════════
   CLIENTS — full detail
   ═══════════════════════════════════════════════════════ */
router.get('/clients/:id', async (request, response) => {
  if (!/^\d+$/.test(request.params.id)) {
    return response.status(400).json({ error: 'Client id is invalid' });
  }
  const userId = Number(request.params.id);

  try {
    const [userSnap, profileSnap] = await Promise.all([
      getDocument('users', userId).get(),
      getDocument('client_profiles', userId).get()
    ]);

    if (!userSnap.exists || userSnap.get('role') !== 'client') {
      return response.status(404).json({ error: 'Client not found' });
    }
    if (userSnap.get('deleted_at')) {
      return response.status(404).json({ error: 'Client not found' });
    }

    const user = userSnap.data();
    const profile = profileSnap.exists ? profileSnap.data() : {};

    const safeList = (promise) => promise.catch(() => []);
    const [
      meals,
      workouts,
      progress,
      bookings,
      messages,
      subscriptions,
      orders
    ] = await Promise.all([
      safeList(listDocuments('meal_logs', { filters: [['user_id', '==', userId]], orderBy: [['logged_at', 'desc']], limit: 20 })),
      safeList(listDocuments('workout_logs', { filters: [['user_id', '==', userId]], orderBy: [['completed_at', 'desc']], limit: 20 })),
      safeList(listDocuments('progress_entries', { filters: [['user_id', '==', userId]], orderBy: [['recorded_at', 'desc']], limit: 20 })),
      safeList(listDocuments('bookings', { filters: [['user_id', '==', userId]], orderBy: [['requested_at', 'desc']], limit: 20 })),
      safeList(listDocuments('messages', { filters: [['user_id', '==', userId]], orderBy: [['created_at', 'asc']], limit: 200 })),
      safeList(listDocuments('subscriptions', { filters: [['user_id', '==', userId]], orderBy: [['created_at', 'desc']], limit: 50 })),
      safeList(listDocuments('shop_orders', { filters: [['user_id', '==', userId]], orderBy: [['created_at', 'desc']], limit: 50 }))
    ]);

    const messageIds = new Set(messages.map((m) => Number(m.id)));
    const [allAttachments, allReactions] = await Promise.all([
      safeList(listDocuments('message_attachments', { limit: 5000 })),
      safeList(listDocuments('message_reactions', { limit: 5000 }))
    ]);

    const attachmentsByMessage = {};
    allAttachments.forEach((a) => {
      const mid = Number(a.message_id);
      if (!messageIds.has(mid)) return;
      (attachmentsByMessage[mid] ||= []).push({
        ...normalizeTimestamps(a),
        url: `/api/admin/messages/attachments/${encodeURIComponent(a.id)}`
      });
    });
    const reactionsByMessage = {};
    allReactions.forEach((r) => {
      const mid = Number(r.message_id);
      if (!messageIds.has(mid)) return;
      (reactionsByMessage[mid] ||= []).push(r);
    });

    const enrichedMessages = normalizeArray(messages).map((m) => ({
      ...m,
      attachments: attachmentsByMessage[Number(m.id)] || [],
      reactions: reactionsByMessage[Number(m.id)] || []
    }));

    const parseSafe = (v) => {
      const d = parseTimestamp(v);
      return d ? d.getTime() : 0;
    };

    const latestProgress = normalizeArray(progress)[0];
    const latestWorkout = normalizeArray(workouts)[0];
    const latestMeal = normalizeArray(meals)[0];
    const latestBooking = normalizeArray(bookings)[0];

    const activityTimestamps = [
      parseSafe(latestProgress?.recorded_at),
      parseSafe(latestWorkout?.completed_at),
      parseSafe(latestMeal?.logged_at),
      parseSafe(latestBooking?.requested_at)
    ].filter(Boolean);

    const lastActivityTs = activityTimestamps.length
      ? Math.max(...activityTimestamps)
      : 0;
    const lastActivity = lastActivityTs
      ? new Date(lastActivityTs).toISOString()
      : null;

    const normSubs = normalizeArray(subscriptions);
    const activeSub = normSubs.find((s) => s.status === 'active') || normSubs[0] || null;

    const normOrders = normalizeArray(orders);
    const paidOrders = normOrders.filter(
      (o) => String(o.status).toLowerCase() === 'successful'
    );
    const totalSpent = paidOrders.reduce(
      (s, o) => s + (Number(o.amount) || 0),
      0
    );

    const pendingBookings = normalizeArray(bookings).filter(
      (b) => b.status === 'pending'
    ).length;

    const {
      avatar_asset_id: _avatarAssetId,
      avatar_public_id: _avatarPublicId,
      avatar_secure_url: _avatarSecureUrl,
      avatar_resource_type: _avatarResourceType,
      avatar_delivery_type: _avatarDeliveryType,
      avatar_format: _avatarFormat,
      avatar_bytes: _avatarBytes,
      ...safeProfile
    } = profile;
    const client = {
      id: user.id,
      name: getPersonFullName(user, profile),
      email: user.email || '',

      created_at: normalizeTimestamps({ created_at: user.created_at }).created_at,
      lastActivity,

      ...safeProfile,
      avatar_url: profile.avatar_asset_id ? `/api/admin/clients/${userId}/avatar` : null,

      goal: profile.goal ?? null,
      height_cm: profile.height_cm ?? null,
      latestWeightKg: latestProgress?.weight_kg ?? null,
      startWeightKg: normalizeArray(progress).slice(-1)[0]?.weight_kg ?? null,
      bodyFatPercent: latestProgress?.body_fat_percent ?? null,

      membership_status: user.membership_status || null,
      membership_plan: user.membership_plan || activeSub?.plan_id || null,
      membership_started_at: activeSub?.started_at || null,
      membership_expires_at: activeSub?.current_period_end || user.membership_expires_at || null,
      subscription: activeSub,

      pending_bookings: pendingBookings,
      total_spent: totalSpent,
      total_orders: paidOrders.length
    };

    response.json({
      client,
      meals: normalizeArray(meals),
      workouts: normalizeArray(workouts),
      progress: normalizeArray(progress).map((entry) => {
        const {
          photo_asset_id: _photoAssetId,
          photo_public_id: _photoPublicId,
          photo_secure_url: _photoSecureUrl,
          photo_resource_type: _photoResourceType,
          photo_delivery_type: _photoDeliveryType,
          photo_format: _photoFormat,
          photo_bytes: _photoBytes,
          ...safeEntry
        } = entry;
        return {
          ...safeEntry,
          photo_url: entry.photo_asset_id ? `/api/admin/clients/${userId}/progress/${entry.id}/photo` : null
        };
      }),
      bookings: normalizeArray(bookings),
      messages: enrichedMessages,
      subscriptions: normSubs,
      orders: normOrders
    });
  } catch (err) {
    console.error('[GET /admin/clients/:id]', err);
    response.status(500).json({ error: 'Could not load client details' });
  }
});

/* ═══════════════════════════════════════════════════════
   BOOKINGS — with ?status= and ?q= and ?from= and ?to=
   ═══════════════════════════════════════════════════════ */
router.get('/bookings', async (request, response) => {
  const records = await listDocuments('bookings', {
    orderBy: [['requested_at', 'desc']],
    limit: 500
  });
  const userIds = [...new Set(records.map((b) => Number(b.user_id)))];
  const users = await Promise.all(userIds.map((id) => getDocument('users', id).get()));
  const userMap = Object.fromEntries(
    users
      .filter((u) => u.exists)
      .map((u) => [Number(u.id), {
        ...u.data(),
        id: u.id
      }])
  );

  let bookings = normalizeArray(records).map((b) => ({
    ...b,
    clientName: getPersonFullName(userMap[Number(b.user_id)] || {}),
    clientEmail: userMap[Number(b.user_id)]?.email || ''
  }));

  const status = String(request.query.status || '').trim();
  if (status && status !== 'all') {
    bookings = bookings.filter(b => b.status === status);
  }

  const q = String(request.query.q || '').trim().toLowerCase();
  if (q) {
    bookings = bookings.filter(b =>
      (b.clientName || '').toLowerCase().includes(q) ||
      (b.service || '').toLowerCase().includes(q)
    );
  }

  const from = request.query.from ? new Date(request.query.from) : null;
  const to = request.query.to ? new Date(request.query.to) : null;
  if (from && !Number.isNaN(from.getTime())) {
    bookings = bookings.filter(b => new Date(b.requested_at) >= from);
  }
  if (to && !Number.isNaN(to.getTime())) {
    bookings = bookings.filter(b => new Date(b.requested_at) <= to);
  }

  response.json({ bookings, total: bookings.length });
});

router.get('/bookings/:id', async (request, response) => {
  const ref = getDocument('bookings', request.params.id);
  const snap = await ref.get();
  if (!snap.exists) return response.status(404).json({ error: 'Booking not found' });
  response.json({ booking: normalizeTimestamps({ id: ref.id, ...snap.data() }) });
});

/* Extended PATCH — status + reschedule + notes */
router.patch('/bookings/:id', async (request, response) => {
  const ref = getDocument('bookings', request.params.id);
  const snap = await ref.get();
  if (!snap.exists) return response.status(404).json({ error: 'Booking not found' });

  const updates = {};
  const body = request.body || {};

  if (Object.hasOwn(body, 'status')) {
    const status = String(body.status || '').trim();
    if (!['pending', 'approved', 'declined', 'cancelled', 'completed', 'no_show'].includes(status)) {
      return response.status(400).json({ error: 'Invalid status' });
    }
    updates.status = status;
    updates[`${status}_at`] = new Date();
  }

  if (Object.hasOwn(body, 'requested_at')) {
    const when = parseTimestamp(body.requested_at);
    if (!when) return response.status(400).json({ error: 'Invalid requested_at' });
    updates.requested_at = when;
  }

  if (Object.hasOwn(body, 'notes')) {
    const notes = String(body.notes || '').trim();
    if (notes.length > 2000) return response.status(400).json({ error: 'Notes too long (max 2000)' });
    updates.notes = notes;
  }

  if (!Object.keys(updates).length) {
    return response.status(400).json({ error: 'No fields to update' });
  }

  updates.updated_at = new Date();
  await ref.set(updates, { merge: true });
  const fresh = await ref.get();
  const updatedBooking = fresh.data();
  const changed = Object.keys(updates).some((key) =>
    key !== 'updated_at' && String(updates[key]) !== String(snap.get(key))
  );
  if (changed) {
    const changedStatus = Object.hasOwn(updates, 'status');
    const changedTime = Object.hasOwn(updates, 'requested_at');
    await notifyUserSafely({
      role: 'client',
      userId: Number(snap.get('user_id')),
      eventKey: `booking:${request.params.id}:admin-change:${updatedBooking.status || ''}:${parseTimestamp(updatedBooking.requested_at)?.toISOString() || ''}`,
      type: 'booking',
      category: 'bookings',
      title: changedStatus ? 'Booking status updated' : 'Booking details updated',
      message: changedStatus
        ? `Your booking request is now ${updatedBooking.status}.`
        : changedTime
          ? 'Your booking time has been changed.'
          : 'Your booking details have been updated.',
      navigateTo: 'bookings'
    });
  }
  return response.json({ booking: normalizeTimestamps({ id: ref.id, ...fresh.data() }) });
});

router.delete('/bookings/:id', async (request, response) => {
  const ref = getDocument('bookings', request.params.id);
  const snap = await ref.get();
  if (!snap.exists) return response.status(404).json({ error: 'Booking not found' });
  const booking = snap.data();
  await ref.delete();
  await notifyUserSafely({
    role: 'client',
    userId: Number(booking.user_id),
    eventKey: `booking:${request.params.id}:removed-by-admin`,
    type: 'booking',
    category: 'bookings',
    title: 'Booking removed',
    message: 'A booking record was removed by the coaching team. Contact the team if you have questions.',
    navigateTo: 'bookings'
  });
  response.json({ deleted: true, id: request.params.id });
});

/* ═══════════════════════════════════════════════════════
   CLIENTS — delete (soft)
   ═══════════════════════════════════════════════════════ */
router.delete('/clients/:id', async (request, response) => {
  if (!/^\d+$/.test(request.params.id)) {
    return response.status(400).json({ error: 'Client id is invalid' });
  }
  const userId = Number(request.params.id);
  const ref = getDocument('users', userId);
  const snap = await ref.get();
  if (!snap.exists || snap.get('role') !== 'client') {
    return response.status(404).json({ error: 'Client not found' });
  }
  await ref.set({
    deleted_at: new Date(),
    deleted_by: Number(request.auth.sub),
    updated_at: new Date()
  }, { merge: true });
  response.json({ deleted: true, id: userId });
});

/* ═══════════════════════════════════════════════════════
   PLANS — extended schema for public catalog pages
   type: 'meal' | 'workout' | 'service'
   ═══════════════════════════════════════════════════════ */

const TAG_COLORS = ['green', 'blue', 'gold', 'purple', 'emerald', 'red', 'slate'];

function sanitizePlanBody(body, { requireType = true } = {}) {
  const out = {};
  const errors = [];

  if (requireType || Object.hasOwn(body, 'type')) {
    const type = String(body.type || '').trim();
    if (type !== 'meal' && type !== 'workout' && type !== 'service') {
      errors.push('type must be "meal", "workout" or "service"');
    }
    out.type = type;
  }

  if (Object.hasOwn(body, 'name') || requireType) {
    const name = String(body.name || '').trim();
    if (!name || name.length > 120) errors.push('name is required (1–120 chars)');
    out.name = name;
  }

  if (Object.hasOwn(body, 'description')) {
    const d = String(body.description || '').trim();
    if (d.length > 1000) errors.push('description too long (max 1000)');
    out.description = d;
  }

  if (Object.hasOwn(body, 'image_url')) {
    const url = String(body.image_url || '').trim();
    if (url && !/^https?:\/\//i.test(url) && !url.startsWith('/')) {
      errors.push('image_url must be an http(s) URL or a path starting with /');
    }
    out.image_url = url;
  }

  if (Object.hasOwn(body, 'video_url')) {
    const v = String(body.video_url || '').trim();
    if (v && !/^https?:\/\//i.test(v)) {
      errors.push('video_url must be an http(s) URL');
    }
    out.video_url = v;
  }

  if (Object.hasOwn(body, 'video_title')) {
    out.video_title = String(body.video_title || '').trim().slice(0, 160);
  }

  if (Object.hasOwn(body, 'video_desc')) {
    out.video_desc = String(body.video_desc || '').trim().slice(0, 600);
  }

  if (Object.hasOwn(body, 'video_category')) {
    const c = String(body.video_category || '').trim();
    if (c && !/^[a-z0-9-]{1,40}$/.test(c)) errors.push('invalid video_category');
    out.video_category = c;
  }

  if (Object.hasOwn(body, 'price')) {
    const p = Number(body.price);
    if (!Number.isFinite(p) || p < 0 || p > 1_000_000) errors.push('price must be 0–1,000,000');
    out.price = p;
  }

  if (Object.hasOwn(body, 'price_unit')) {
    const u = String(body.price_unit || 'one-time').trim();
    if (!['one-time', 'month', 'week', 'year'].includes(u)) errors.push('invalid price_unit');
    out.price_unit = u;
  }

  if (Object.hasOwn(body, 'tag')) {
    out.tag = String(body.tag || '').trim().slice(0, 40);
  }

  if (Object.hasOwn(body, 'tag_color')) {
    const c = String(body.tag_color || 'gold').trim();
    if (!TAG_COLORS.includes(c)) errors.push('invalid tag_color');
    out.tag_color = c;
  }

  if (Object.hasOwn(body, 'features')) {
    const arr = Array.isArray(body.features) ? body.features : [];
    if (arr.length > 20) errors.push('too many features (max 20)');
    out.features = arr.map(f => String(f || '').trim().slice(0, 160)).filter(Boolean);
  }

  if (Object.hasOwn(body, 'items')) {
    const arr = Array.isArray(body.items) ? body.items : [];
    if (arr.length > 100) errors.push('too many items (max 100)');
    out.items = arr.map(item => {
      if (!item || typeof item !== 'object') return null;
      const label = String(item.name || '').trim().slice(0, 160);
      if (!label) return null;
      return {
        name: label,
        calories: Number(item.calories) || 0,
        protein_g: Number(item.protein_g || item.protein) || 0,
        carbs_g: Number(item.carbs_g || item.carbs) || 0,
        fat_g: Number(item.fat_g || item.fat) || 0
      };
    }).filter(Boolean);
  }

  if (Object.hasOwn(body, 'featured')) out.featured = body.featured === true;
  if (Object.hasOwn(body, 'is_active')) out.is_active = body.is_active !== false;

  if (Object.hasOwn(body, 'sort_order')) {
    out.sort_order = Number(body.sort_order) || 0;
  }

  return { out, errors };
}

async function resolvePlanImage(body, userId, existing = null, recordId = null) {
  const assetId = Number(body.image_asset_id);
  if (Number.isInteger(assetId) && assetId > 0) {
    const snapshot = await getDocument('uploaded_assets', assetId).get();
    if (!snapshot.exists) return { error: 'The uploaded image is no longer available. Upload it again.' };
    const asset = snapshot.data();
    const isCurrentAsset = existing && Number(existing.image_asset_id) === assetId;
    if (asset.scope !== 'plan-image' ||
        (Number(asset.owner_user_id) !== Number(userId) && !isCurrentAsset) ||
        (asset.status !== 'staged' && !(isCurrentAsset && asset.status === 'attached' &&
          asset.attached_collection === 'plans' &&
          String(asset.attached_record_id) === String(recordId)))) {
      return { error: 'This uploaded image is not available for this plan.' };
    }
    return {
      fields: {
        image_url: asset.secure_url,
        image_asset_id: assetId,
        image_public_id: asset.public_id,
        image_resource_type: asset.resource_type,
        image_format: asset.format,
        image_bytes: asset.bytes
      },
      asset
    };
  }
  if (existing && (!Object.hasOwn(body, 'image_url') || body.image_url === existing.image_url)) {
    return {
      fields: {
        image_url: existing.image_url || '',
        image_asset_id: existing.image_asset_id || null,
        image_public_id: existing.image_public_id || null,
        image_resource_type: existing.image_resource_type || null,
        image_format: existing.image_format || null,
        image_bytes: existing.image_bytes || null
      },
      asset: null
    };
  }
  if (!body.image_url) {
    return {
      fields: {
        image_url: '', image_asset_id: null, image_public_id: null,
        image_resource_type: null, image_format: null, image_bytes: null
      },
      asset: null
    };
  }
  return { error: 'Upload an image through the plan editor rather than entering an external URL.' };
}

async function attachPlanImage(asset, planId, userId) {
  if (!asset) return;
  const result = await attachUpload(asset.id, {
    ownerUserId: asset.owner_user_id,
    uploadedBy: userId,
    scope: 'plan-image',
    collection: 'plans',
    recordId: planId,
    allowExisting: true
  });
  if (result.error) {
    const error = new Error(result.error);
    error.status = 409;
    throw error;
  }
}

/* ── GET /admin/plans ─────────────────────────────────── */
router.get('/plans', async (request, response) => {
  try {
    const typeFilter = String(request.query.type || '').trim();

    const filters = [];
    if (typeFilter === 'meal' || typeFilter === 'workout' || typeFilter === 'service') {
      filters.push(['type', '==', typeFilter]);
    }

    let plans;
    try {
      plans = await listDocuments('plans', {
        ...(filters.length ? { filters } : {}),
        orderBy: [['created_at', 'desc']],
        limit: 500
      });
    } catch (e) {
      if (e.code === 5 || /NOT_FOUND/i.test(String(e.message))) {
        return response.json({ plans: [], total: 0 });
      }
      throw e;
    }

    let normalized = normalizeArray(plans);
    // Defensive: keep the JS filter so a stale index can't leak the other type
    if (typeFilter === 'meal' || typeFilter === 'workout' || typeFilter === 'service') {
      normalized = normalized.filter((p) => p.type === typeFilter);
    }

    response.json({ plans: normalized, total: normalized.length });
  } catch (err) {
    console.error('[GET /admin/plans]', err);
    response.status(500).json({ error: 'Could not load plans' });
  }
});

/* ── POST /admin/plans (transaction-safe, self-healing) ─ */
router.post('/plans', async (request, response) => {
  try {
    const body = request.body || {};
    const image = await resolvePlanImage(body, request.auth.sub);
    if (image.error) return response.status(400).json({ error: image.error });
    const { out, errors } = sanitizePlanBody({ ...body, ...image.fields }, { requireType: true });
    if (errors.length) return response.status(400).json({ error: errors.join('; ') });

    const db = getFirestore();
    const counterRef = getDocument('_counters', 'plans');
    const now = new Date();
    let createdDoc = null;

    await db.runTransaction(async (tx) => {
      const counterSnap = await tx.get(counterRef);
      let id = counterSnap.exists ? Number(counterSnap.get('value')) || 0 : 0;

      // Skip any IDs that already exist (self-heal drift)
      let candidateRef;
      do {
        id += 1;
        candidateRef = getDocument('plans', id);
      } while ((await tx.get(candidateRef)).exists);

      const doc = {
        id,
        type: out.type,
        name: out.name,
        description: out.description || '',
        image_url: out.image_url || '',
        image_asset_id: image.fields.image_asset_id,
        image_public_id: image.fields.image_public_id,
        image_resource_type: image.fields.image_resource_type,
        image_format: image.fields.image_format,
        image_bytes: image.fields.image_bytes,
        price: out.price ?? 0,
        price_unit: out.price_unit || 'one-time',
        tag: out.tag || '',
        tag_color: out.tag_color || 'gold',
        features: out.features || [],
        items: out.items || [],
        featured: out.featured || false,
        is_active: out.is_active !== false,
        sort_order: out.sort_order ?? 0,

        // video preview metadata (used by the public training-programs page)
        video_url: out.video_url || '',
        video_title: out.video_title || '',
        video_desc: out.video_desc || '',
        video_category: out.video_category || '',

        // engagement counter (needed by POST /api/public/plans/:id/like)
        likes: 0,

        created_by: Number(request.auth.sub),
        created_at: now,
        updated_at: now
      };

      tx.create(candidateRef, doc);
      tx.set(counterRef, { value: id }, { merge: true });
      createdDoc = doc;
    });

    try {
      if (image.asset) await attachPlanImage(image.asset, createdDoc.id, request.auth.sub);
    } catch (error) {
      await getDocument('plans', createdDoc.id).delete();
      if (image.asset) await cleanupUpload(image.asset.id).catch((cleanupError) => {
        console.error('[uploads] Plan image rollback pending:', cleanupError.code);
      });
      return response.status(409).json({ error: 'The uploaded image could not be attached to this plan. Please retry.' });
    }
    response.status(201).json({ plan: normalizeTimestamps(createdDoc) });
  } catch (err) {
    console.error('[POST /admin/plans]', err);
    if (err.code === 6) {
      return response.status(409).json({ error: 'Plan id collision — refresh and try again' });
    }
    response.status(500).json({ error: 'Could not save plan' });
  }
});

/* ── PUT /admin/plans/:id ────────────────────────────── */
router.put('/plans/:id', async (request, response) => {
  try {
    const id = Number(request.params.id);
    if (!id) return response.status(400).json({ error: 'invalid id' });

    const ref = getDocument('plans', id);
    const snap = await ref.get();
    if (!snap.exists) return response.status(404).json({ error: 'plan not found' });

    const existing = snap.data();
    const body = request.body || {};
    const image = await resolvePlanImage(body, request.auth.sub, existing, id);
    if (image.error) return response.status(400).json({ error: image.error });
    const { out, errors } = sanitizePlanBody({ ...body, ...image.fields }, { requireType: false });
    if (errors.length) return response.status(400).json({ error: errors.join('; ') });

    // Type cannot be changed after creation
    delete out.type;

    out.updated_at = new Date();
    out.image_asset_id = image.fields.image_asset_id;
    out.image_public_id = image.fields.image_public_id;
    out.image_resource_type = image.fields.image_resource_type;
    out.image_format = image.fields.image_format;
    out.image_bytes = image.fields.image_bytes;
    if (image.asset) await attachPlanImage(image.asset, id, request.auth.sub);
    try {
      await ref.set(out, { merge: true });
    } catch (error) {
      if (image.asset && Number(image.asset.id) !== Number(existing.image_asset_id)) {
        await cleanupUpload(image.asset.id).catch((cleanupError) => {
          console.error('[uploads] Plan image rollback pending:', cleanupError.code);
        });
      }
      throw error;
    }
    if (existing.image_asset_id && Number(existing.image_asset_id) !== Number(out.image_asset_id)) {
      await cleanupUpload(existing.image_asset_id).catch((error) => console.error('[uploads] Replaced plan image cleanup pending:', error.code));
    }
    const fresh = await ref.get();
    response.json({ plan: normalizeTimestamps({ id, ...fresh.data() }) });
  } catch (err) {
    console.error('[PUT /admin/plans/:id]', err);
    response.status(500).json({ error: 'Could not update plan' });
  }
});

/* ── DELETE /admin/plans/:id ─────────────────────────── */
router.delete('/plans/:id', async (request, response) => {
  try {
    const id = Number(request.params.id);
    if (!id) return response.status(400).json({ error: 'invalid id' });

    const ref = getDocument('plans', id);
    const snap = await ref.get();
    if (!snap.exists) return response.status(404).json({ error: 'plan not found' });

    await ref.delete();
    if (snap.get('image_asset_id')) {
      await cleanupUpload(snap.get('image_asset_id')).catch((error) => console.error('[uploads] Deleted plan image cleanup pending:', error.code));
    }
    response.json({ deleted: true, id });
  } catch (err) {
    console.error('[DELETE /admin/plans/:id]', err);
    response.status(500).json({ error: 'Could not delete plan' });
  }
});

/* ═══════════════════════════════════════════════════════
   PLAN IMAGE UPLOAD
   ═══════════════════════════════════════════════════════ */
const PLAN_UPLOAD_DIR = path.resolve(config.uploadDirectory || path.join(__dirname, '../../../storage/uploads'), 'plans');
const planUpload = createUploadMiddleware('plan-image');

router.post('/plans/upload', planUpload, async (request, response) => {
  if (!request.file) return response.status(400).json({ error: 'No file uploaded' });
  const asset = await trackUpload(request.file, {
    scope: 'plan-image',
    ownerUserId: request.auth.sub,
    uploadedBy: request.auth.sub
  });
  response.status(201).json({ ...publicUploadFields(asset), url: asset.secure_url });
});

router.get('/plans/images/:storedName', async (request, response) => {
  const storedName = path.basename(request.params.storedName);
  const filePath = path.join(PLAN_UPLOAD_DIR, storedName);
  try {
    await fs.access(filePath);
    response.sendFile(filePath);
  } catch {
    response.status(404).json({ error: 'Image not found' });
  }
});

/* ═══════════════════════════════════════════════════════
   MEAL LOGS — edit
   ═══════════════════════════════════════════════════════ */
router.patch('/meals/:id', async (request, response) => {
  const ref = getDocument('meal_logs', request.params.id);
  const snap = await ref.get();
  if (!snap.exists) return response.status(404).json({ error: 'Meal not found' });

  const updates = {};
  if (Object.hasOwn(request.body, 'meal_name')) {
    const name = String(request.body.meal_name || '').trim();
    if (!name || name.length > 120) return response.status(400).json({ error: 'Invalid meal name' });
    updates.meal_name = name;
  }
  if (Object.hasOwn(request.body, 'calories')) {
    const c = Number(request.body.calories);
    if (!Number.isInteger(c) || c < 0 || c > 10000) return response.status(400).json({ error: 'Invalid calories' });
    updates.calories = c;
  }
  if (Object.hasOwn(request.body, 'protein_g')) {
    const p = Number(request.body.protein_g);
    if (!Number.isFinite(p) || p < 0 || p > 1000) return response.status(400).json({ error: 'Invalid protein' });
    updates.protein_g = p;
  }
  if (!Object.keys(updates).length) return response.status(400).json({ error: 'No fields to update' });
  updates.updated_at = new Date();
  await ref.set(updates, { merge: true });
  const fresh = await ref.get();
  response.json({ meal: normalizeTimestamps({ id: ref.id, ...fresh.data() }) });
});

/* ═══════════════════════════════════════════════════════
   WORKOUT LOGS — edit
   ═══════════════════════════════════════════════════════ */
router.patch('/workouts/:id', async (request, response) => {
  const ref = getDocument('workout_logs', request.params.id);
  const snap = await ref.get();
  if (!snap.exists) return response.status(404).json({ error: 'Workout not found' });

  const updates = {};
  if (Object.hasOwn(request.body, 'workout_name')) {
    const name = String(request.body.workout_name || '').trim();
    if (!name || name.length > 120) return response.status(400).json({ error: 'Invalid workout name' });
    updates.workout_name = name;
  }
  if (Object.hasOwn(request.body, 'duration_minutes')) {
    const d = Number(request.body.duration_minutes);
    if (!Number.isInteger(d) || d < 1 || d > 1440) return response.status(400).json({ error: 'Invalid duration' });
    updates.duration_minutes = d;
  }
  if (!Object.keys(updates).length) return response.status(400).json({ error: 'No fields to update' });
  updates.updated_at = new Date();
  await ref.set(updates, { merge: true });
  const fresh = await ref.get();
  response.json({ workout: normalizeTimestamps({ id: ref.id, ...fresh.data() }) });
});

/* ═══════════════════════════════════════════════════════
   ORDERS
   ═══════════════════════════════════════════════════════ */
router.get('/orders', async (request, response) => {
  let orders = await listDocuments('shop_orders', { orderBy: [['created_at', 'desc']], limit: 500 });
  orders = normalizeArray(orders);

  const status = String(request.query.status || '').trim();
  if (status && status !== 'all') {
    orders = orders.filter(o => o.status === status);
  }
  const q = String(request.query.q || '').trim().toLowerCase();
  if (q) {
    orders = orders.filter(o =>
      (o.customer_name || '').toLowerCase().includes(q) ||
      (o.customer_email || '').toLowerCase().includes(q) ||
      (o.tx_ref || '').toLowerCase().includes(q)
    );
  }
  response.json({ orders, total: orders.length });
});

/* ═══════════════════════════════════════════════════════
   PAYMENTS — unified list from shop orders + subscriptions
   ═══════════════════════════════════════════════════════ */
router.get('/payments', async (request, response) => {
  const [orders, subs] = await Promise.all([
    listDocuments('shop_orders', { orderBy: [['created_at', 'desc']], limit: 1000 }),
    listDocuments('subscriptions', { orderBy: [['created_at', 'desc']], limit: 1000 })
  ]);

  const payments = [
    ...normalizeArray(orders).map(o => ({
      id: String(o.id),
      user: o.customer_name || o.customer_email || 'Guest',
      kind: 'shop',
      label: o.items_summary || o.tx_ref || `Order #${o.id}`,
      amount: Number(o.amount) || 0,
      status: String(o.status || '').toLowerCase() === 'successful' ? 'paid' : String(o.status || 'pending'),
      date: o.created_at
    })),
    ...normalizeArray(subs).map(s => ({
      id: String(s.id),
      user: s.member_name || s.member_email || 'Member',
      kind: 'subscription',
      label: s.plan_id || s.plan || 'Subscription',
      amount: Number(s.amount) || 0,
      status: s.status || 'pending',
      date: s.created_at
    }))
  ].sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0));

  let filtered = payments;
  const status = String(request.query.status || '').trim();
  if (status) filtered = filtered.filter(p => p.status === status);
  const type = String(request.query.type || '').trim();
  if (type) filtered = filtered.filter(p => p.kind === type);
  const q = String(request.query.q || '').trim().toLowerCase();
  if (q) filtered = filtered.filter(p =>
    (p.user || '').toLowerCase().includes(q) || (p.label || '').toLowerCase().includes(q)
  );

  response.json({ payments: filtered, total: filtered.length });
});

/* ═══════════════════════════════════════════════════════
   SUBSCRIPTIONS — active + catalog
   ═══════════════════════════════════════════════════════ */
router.get('/subscriptions', async (request, response) => {
  let subs = (await listDocuments('subscriptions', { orderBy: [['created_at', 'desc']], limit: 1000 }))
    .map((sub) => {
      const expiry = parseTimestamp(sub.trial_ends_at || sub.current_period_end || sub.ends_at);
      const ended = expiry && expiry.getTime() <= Date.now() &&
        (['active', 'trialing', 'past_due'].includes(sub.status) ||
          (sub.status === 'cancelled' && sub.cancel_at_period_end === true));
      return {
        ...sub,
        status: ended ? 'expired' : sub.status,
        payment_status: sub.payment_reference ? 'successful'
          : sub.source === 'trial' ? 'trial' : sub.source === 'manual' ? 'recorded' : '—'
      };
    });
  const paymentRows = await listDocuments('subscription_payments', {
    orderBy: [['created_at', 'desc']],
    limit: 1000
  });
  const existingReferences = new Set(subs.map((sub) => sub.payment_reference).filter(Boolean));
  subs = subs.concat(paymentRows
    .filter((payment) => payment.status !== 'successful' && !existingReferences.has(payment.tx_ref))
    .map((payment) => ({
      ...payment,
      id: payment.id,
      status: payment.status,
      payment_status: payment.status,
      payment_reference: payment.tx_ref,
      billing_period: payment.billing_period,
      record_type: 'payment'
    })));
  const q = String(request.query.q || '').trim().toLowerCase();
  const status = String(request.query.status || '').trim().toLowerCase();
  if (status && status !== 'all') subs = subs.filter((sub) => String(sub.status || '').toLowerCase() === status);
  const users = await Promise.all([...new Set(subs.map((sub) => String(sub.user_id)))].map(async (id) => {
    const snapshot = await getDocument('users', id).get();
    return [id, snapshot.exists ? snapshot.data() : null];
  }));
  const userById = new Map(users);
  let subscriptions = normalizeArray(subs.map((sub) => ({
    ...sub,
    user: userById.get(String(sub.user_id))
      ? { name: userById.get(String(sub.user_id)).name, email: userById.get(String(sub.user_id)).email }
      : null
  })));
  if (q) subscriptions = subscriptions.filter((sub) => [
    sub.user?.name, sub.user?.email, sub.plan_name, sub.plan_id, sub.status,
    sub.payment_reference, sub.reference, sub.flutterwave_transaction_id
  ].some((value) => String(value || '').toLowerCase().includes(q)));
  response.json({ subscriptions, total: subscriptions.length });
});

router.post('/subscriptions/:id/cancel', async (request, response) => {
  const ref = getDocument('subscriptions', request.params.id);
  const now = new Date();
  const result = await getFirestore().runTransaction(async (transaction) => {
    const subscription = await transaction.get(ref);
    if (!subscription.exists) return { error: 'Subscription not found.', status: 404 };
    const current = subscription.data();
    if (!['active', 'trialing'].includes(current.status)) {
      return { error: 'This subscription cannot be cancelled.', status: 409 };
    }
    const ends = parseTimestamp(current.trial_ends_at || current.current_period_end) || now;
    const updates = {
      status: 'cancelled',
      cancel_at_period_end: true,
      cancelled_at: now,
      current_period_end: ends,
      updated_at: now,
      cancellation_source: 'admin'
    };
    transaction.update(ref, updates);
    transaction.set(getDocument('users', current.user_id), {
      membership_status: 'cancelled',
      membership_expires_at: ends,
      updated_at: now
    }, { merge: true });
    return { subscription: { id: ref.id, ...current, ...updates } };
  });
  if (result.error) return response.status(result.status).json({ error: result.error });
  await notifyUserSafely({
    role: 'client',
    userId: Number(result.subscription.user_id),
    eventKey: `subscription:${result.subscription.id}:cancelled`,
    type: 'subscription',
    category: 'payments',
    title: 'Membership cancellation scheduled',
    message: 'Your access remains available until the current trial or paid period ends.',
    navigateTo: 'payments',
    essential: true
  });
  response.json({ subscription: normalizeTimestamps(result.subscription) });
});

router.get('/subscription-plans', async (_request, response) => {
  await ensureDefaultPlans();
  const plans = await listDocuments('subscription_plans', { limit: 500 });
  plans.sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
  response.json({ plans: normalizeArray(plans) });
});

router.post('/subscription-plans', async (request, response) => {
  const parsed = validatePlan(request.body || {}, { creating: true });
  if (parsed.error) return response.status(400).json({ error: parsed.error });
  const ref = getDocument('subscription_plans', parsed.value.id);
  try {
    await ref.create({ ...parsed.value, created_at: new Date(), updated_at: new Date() });
  } catch (error) {
    if (error.code === 6 || /already exists/i.test(error.message)) {
      return response.status(409).json({ error: 'A plan with this ID already exists.' });
    }
    throw error;
  }
  response.status(201).json({ plan: { id: ref.id, ...parsed.value } });
});

router.put('/subscription-plans/:id', async (request, response) => {
  const body = request.body || {};
  if (body.id !== undefined && String(body.id) !== request.params.id) {
    return response.status(400).json({ error: 'Plan IDs cannot be changed after creation.' });
  }
  const planBody = { ...body };
  delete planBody.id;
  const parsed = validatePlan(planBody);
  if (parsed.error) return response.status(400).json({ error: parsed.error });
  const ref = getDocument('subscription_plans', request.params.id);
  const snapshot = await ref.get();
  if (!snapshot.exists) return response.status(404).json({ error: 'Plan not found.' });
  const updates = { ...parsed.value, updated_at: new Date() };
  await ref.set(updates, { merge: true });
  response.json({ plan: { id: ref.id, ...snapshot.data(), ...updates } });
});

router.delete('/subscription-plans/:id', async (request, response) => {
  const ref = getDocument('subscription_plans', request.params.id);
  const snapshot = await ref.get();
  if (!snapshot.exists) return response.status(404).json({ error: 'Plan not found.' });
  const [subscriptions, payments] = await Promise.all([
    listDocuments('subscriptions', { filters: [['plan_id', '==', request.params.id]], limit: 1 }),
    listDocuments('subscription_payments', { filters: [['plan_id', '==', request.params.id]], limit: 1 })
  ]);
  if (subscriptions.length || payments.length) {
    return response.status(409).json({
      error: 'This plan has subscription or payment history. Deactivate it instead of deleting it.'
    });
  }
  await ref.delete();
  response.status(204).end();
});

/* ═══════════════════════════════════════════════════════
   SUBSCRIPTIONS — record manual payment
   ═══════════════════════════════════════════════════════ */
router.post('/subscriptions/manual', async (request, response) => {
  const body = request.body || {};
  const userId = Number(body.user_id);
  const planId = String(body.plan_id || '').trim();
  const period = String(body.billing_period || '').trim();
  const method = String(body.payment_method || '').trim();
  const amount = Number(body.amount);
  const reference = String(body.reference || '').trim().slice(0, 120);
  const notes = String(body.notes || '').trim().slice(0, 500);

  if (!userId) return response.status(400).json({ error: 'user_id is required' });
  if (!BILLING_PERIODS[period]) {
    return response.status(400).json({ error: 'billing_period must be monthly, quarterly, or yearly' });
  }
  if (!['cash', 'mtn_momo', 'airtel_money', 'zamtel_money', 'bank_transfer', 'other'].includes(method)) {
    return response.status(400).json({ error: 'Unknown payment_method' });
  }
  if (!Number.isFinite(amount) || amount <= 0 || amount > 1000000) {
    return response.status(400).json({ error: 'Amount must be between 0 and 1,000,000' });
  }

  if (!/^[a-z0-9][a-z0-9_-]{0,59}$/.test(planId)) return response.status(400).json({ error: 'Unknown plan_id' });
  const plan = await getPlan(planId);
  if (!plan) return response.status(400).json({ error: 'Unknown plan_id' });
  if (reference) {
    const duplicate = await listDocuments('subscriptions', {
      filters: [['reference', '==', reference]],
      limit: 1
    });
    if (duplicate.length) return response.status(409).json({ error: 'This payment reference is already recorded.' });
  }

  const now = new Date();
  const ends = addBillingPeriod(now, period);
  const subId = await allocateId('subscriptions');

  const subscription = {
    id: subId,
    user_id: userId,
    member_name: '',
    member_email: '',
    plan_name: plan.name,
    plan_id: planId,
    billing_period: period,
    amount,
    currency: 'ZMW',
    payment_method: method,
    reference: reference || null,
    notes: notes || null,
    status: 'active',
    started_at: now,
    current_period_end: ends,
    source: 'manual',
    recorded_by: Number(request.auth.sub),
    created_at: now,
    updated_at: now
  };

  const userRef = getDocument('users', userId);
  const subscriptionRef = getDocument('subscriptions', subId);
  const userData = await getFirestore().runTransaction(async (transaction) => {
    const userSnap = await transaction.get(userRef);
    if (!userSnap.exists || userSnap.get('role') !== 'client') return null;
    const user = userSnap.data();
    const storedSubscription = {
      ...subscription,
      member_name: getPersonFullName(user),
      member_email: user.email || ''
    };
    transaction.create(subscriptionRef, storedSubscription);
    transaction.set(userRef, {
      membership_status: 'active',
      membership_plan: planId,
      membership_current_subscription_id: String(subId),
      membership_started_at: now,
      membership_renewed_at: now,
      membership_expires_at: ends,
      updated_at: now
    }, { merge: true });
    return storedSubscription;
  });
  if (!userData) return response.status(404).json({ error: 'Client not found' });

  await notifyUserSafely({
    role: 'client',
    userId,
    eventKey: `subscription:${subId}:activated`,
    type: 'subscription',
    category: 'payments',
    title: 'Membership activated',
    message: `Your ${plan.name} membership payment was recorded and your membership is active.`,
    navigateTo: 'payments',
    essential: true
  });
  response.status(201).json({
    subscription: normalizeTimestamps(userData),
    message: 'Payment recorded and membership activated.'
  });
});

/* ═══════════════════════════════════════════════════════
   SALES
   ═══════════════════════════════════════════════════════ */
router.get('/sales', async (_request, response) => {
  const orders = await listDocuments('shop_orders', {
    filters: [['status', '==', 'successful']],
    orderBy: [['created_at', 'desc']],
    limit: 5000
  });
  const byMonth = new Map();
  orders.forEach((order) => {
    const t = parseTimestamp(order.created_at);
    if (!t) return;
    const month = `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}`;
    const row = byMonth.get(month) || { month, orders: 0, revenue: 0 };
    row.orders += 1;
    row.revenue += Number(order.amount) || 0;
    byMonth.set(month, row);
  });
  const monthly = [...byMonth.values()].sort((a, b) => a.month.localeCompare(b.month));
  response.json({
    currency: 'ZMW',
    completedOrders: orders.length,
    revenue: orders.reduce((total, order) => total + (Number(order.amount) || 0), 0),
    monthly
  });
});

registerNotificationRoutes(router, 'admin');

/* ═══════════════════════════════════════════════════════
   CONTENT / CMS
   ═══════════════════════════════════════════════════════ */
router.get('/content', async (_request, response) => {
  const items = await listDocuments('content_blocks', {
    orderBy: [['updated_at', 'desc']],
    limit: 500
  });
  response.json({ content: normalizeArray(items) });
});

router.post('/content', async (request, response) => {
  const body = request.body || {};
  const title = String(body.title || '').trim();
  const slug = String(body.slug || '').trim().toLowerCase().replace(/[^a-z0-9-]/g, '-');
  const kind = String(body.kind || 'page').trim();
  const bodyText = String(body.body || '').trim();
  const published = body.published !== false;

  if (!title || title.length > 160) return response.status(400).json({ error: 'Title required (max 160)' });
  if (!slug || slug.length > 80) return response.status(400).json({ error: 'Slug required (max 80)' });
  if (bodyText.length > 20000) return response.status(400).json({ error: 'Body too long (max 20k)' });

  const id = await allocateId('content_blocks');
  const doc = {
    id, title, slug, kind, body: bodyText, published,
    created_by: Number(request.auth.sub),
    created_at: new Date(), updated_at: new Date()
  };
  await getCollection('content_blocks').doc(String(id)).create(doc);
  response.status(201).json({ content: normalizeTimestamps(doc) });
});

router.put('/content/:id', async (request, response) => {
  const id = Number(request.params.id);
  if (!id) return response.status(400).json({ error: 'Invalid id' });
  const ref = getDocument('content_blocks', id);
  const snap = await ref.get();
  if (!snap.exists) return response.status(404).json({ error: 'Content not found' });

  const body = request.body || {};
  const updates = { updated_at: new Date() };
  if (Object.hasOwn(body, 'title')) {
    const title = String(body.title || '').trim();
    if (!title || title.length > 160) return response.status(400).json({ error: 'Invalid title' });
    updates.title = title;
  }
  if (Object.hasOwn(body, 'slug')) {
    const slug = String(body.slug || '').trim().toLowerCase().replace(/[^a-z0-9-]/g, '-');
    if (!slug || slug.length > 80) return response.status(400).json({ error: 'Invalid slug' });
    updates.slug = slug;
  }
  if (Object.hasOwn(body, 'body')) {
    const b = String(body.body || '').trim();
    if (b.length > 20000) return response.status(400).json({ error: 'Body too long' });
    updates.body = b;
  }
  if (typeof body.published === 'boolean') updates.published = body.published;

  await ref.set(updates, { merge: true });
  const fresh = await ref.get();
  response.json({ content: normalizeTimestamps({ id, ...fresh.data() }) });
});

router.delete('/content/:id', async (request, response) => {
  const id = Number(request.params.id);
  if (!id) return response.status(400).json({ error: 'Invalid id' });
  const ref = getDocument('content_blocks', id);
  const snap = await ref.get();
  if (!snap.exists) return response.status(404).json({ error: 'Content not found' });
  await ref.delete();
  response.json({ deleted: true, id });
});

/* ═══════════════════════════════════════════════════════
   COACHING PROGRAMS
   ═══════════════════════════════════════════════════════ */
router.get('/programs', async (_request, response) => {
  await seedPrograms();
  const programs = await listDocuments('coaching_programs', { orderBy: [['name', 'asc']], limit: 200 });
  programs.sort((a, b) => Number(b.is_active) - Number(a.is_active));
  response.json({ programs: normalizeArray(programs) });
});

router.post('/programs', async (request, response) => {
  const name = typeof request.body.name === 'string' ? request.body.name.trim() : '';
  const description = typeof request.body.description === 'string' ? request.body.description.trim() : '';
  const duration = Number(request.body.duration_weeks);
  if (!name || name.length > 160 || description.length > 5000 ||
    !Number.isInteger(duration) || duration < 1 || duration > 104) {
    return response.status(400).json({ error: 'Program details are invalid' });
  }
  const id = await allocateId('coaching_programs');
  const program = {
    id, name, description, duration_weeks: duration,
    is_active: true, created_at: new Date(), updated_at: new Date()
  };
  await getDocument('coaching_programs', id).create(program);
  response.status(201).json({ program: normalizeTimestamps(program) });
});

router.put('/programs/:id', async (request, response) => {
  if (!/^\d+$/.test(request.params.id)) {
    return response.status(400).json({ error: 'Program id is invalid' });
  }
  const name = typeof request.body.name === 'string' ? request.body.name.trim() : '';
  const description = typeof request.body.description === 'string' ? request.body.description.trim() : '';
  const duration = Number(request.body.duration_weeks);
  const isActive = request.body.is_active;
  if (!name || name.length > 160 || description.length > 5000 ||
    !Number.isInteger(duration) || duration < 1 || duration > 104 ||
    typeof isActive !== 'boolean') {
    return response.status(400).json({ error: 'Program details are invalid' });
  }
  const programRef = getDocument('coaching_programs', request.params.id);
  const existing = await programRef.get();
  if (!existing.exists) return response.status(404).json({ error: 'Program not found' });
  const program = {
    ...existing.data(), name, description, duration_weeks: duration,
    is_active: isActive, updated_at: new Date()
  };
  await programRef.set(program);
  response.json({ program: normalizeTimestamps(program) });
});

/* ═══════════════════════════════════════════════════════
   SETTINGS
   ═══════════════════════════════════════════════════════ */
const defaultSettings = {
  business_name: 'ComboMaster Fitness',
  contact_email: 'admin@combomaster.com',
  sound_enabled: true,
  typing_indicator_enabled: true,
  reactions_enabled: true,
  attachments_enabled: true,
  read_receipts_enabled: true
};

router.get('/settings', async (_request, response) => {
  const keys = Object.keys(defaultSettings);
  const rows = await Promise.all(keys.map((key) => getDocument('business_settings', key).get()));
  const settings = { ...defaultSettings };
  rows.forEach((snapshot) => {
    if (snapshot.exists) settings[snapshot.id] = snapshot.get('setting_value');
  });
  response.json({ settings });
});

router.put('/settings', async (request, response) => {
  const next = { ...defaultSettings };
  if (typeof request.body.business_name === 'string') next.business_name = request.body.business_name.trim();
  if (typeof request.body.contact_email === 'string') next.contact_email = request.body.contact_email.trim();
  for (const key of ['sound_enabled', 'typing_indicator_enabled', 'reactions_enabled', 'attachments_enabled', 'read_receipts_enabled']) {
    if (typeof request.body[key] === 'boolean') next[key] = request.body[key];
  }

  if (!next.business_name || next.business_name.length > 160 ||
    next.contact_email.length > 254 ||
    (next.contact_email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(next.contact_email))) {
    return response.status(400).json({ error: 'Business settings are invalid' });
  }

  const batch = getCollection('business_settings').firestore.batch();
  Object.entries(next).forEach(([key, value]) => {
    batch.set(getDocument('business_settings', key), {
      setting_value: value,
      updated_by: Number(request.auth.sub),
      updated_at: new Date()
    });
  });
  await batch.commit();
  response.json({ settings: next });
});

/* ═══════════════════════════════════════════════════════
   MESSAGES — threads list, enriched
   ═══════════════════════════════════════════════════════ */
router.get('/messages', async (_request, response) => {
  const [records, clients] = await Promise.all([
    listDocuments('messages', { orderBy: [['created_at', 'asc']], limit: 2000 }),
    listDocuments('users', { filters: [['role', '==', 'client']], limit: 2000 })
  ]);

  const clientMap = Object.fromEntries(clients.map(u => [Number(u.id), { name: u.name, email: u.email }]));

  const [allAttachments, allReactions] = await Promise.all([
    listDocuments('message_attachments', { limit: 5000 }),
    listDocuments('message_reactions', { limit: 5000 })
  ]);

  const attachmentsByMessage = {};
  allAttachments.forEach(a => {
    (attachmentsByMessage[a.message_id] ||= []).push({
      ...normalizeTimestamps(a),
      url: `/api/admin/messages/attachments/${encodeURIComponent(a.id)}`
    });
  });
  const reactionsByMessage = {};
  allReactions.forEach(r => {
    (reactionsByMessage[r.message_id] ||= []).push(r);
  });

  const messages = normalizeArray(records).map(m => ({
    ...m,
    client_name: clientMap[Number(m.user_id)]?.name || 'Unknown client',
    client_email: clientMap[Number(m.user_id)]?.email || '',
    attachments: attachmentsByMessage[m.id] || [],
    reactions: reactionsByMessage[m.id] || []
  }));

  const threads = {};
  messages.forEach(m => {
    const key = String(m.user_id);
    (threads[key] ||= []).push(m);
  });

  response.json({ messages, threads });
});

/* ═══════════════════════════════════════════════════════
   MESSAGES — send (with optional reply + attachment)
   ═══════════════════════════════════════════════════════ */
router.post('/messages/:userId', async (request, response) => {
  if (!/^\d+$/.test(request.params.userId)) {
    return response.status(400).json({ error: 'Client id is invalid' });
  }
  const userId = Number(request.params.userId);
  const body = typeof request.body.body === 'string' ? request.body.body.trim() : '';
  const replyTo = request.body.reply_to != null ? Number(request.body.reply_to) : null;
  const attachmentId = request.body.attachment_id != null ? Number(request.body.attachment_id) : null;

  if ((!body || body.length > 4000) && !attachmentId) {
    return response.status(400).json({ error: 'Message must be 1–4000 chars, or include an attachment' });
  }

  const clientSnap = await getDocument('users', userId).get();
  if (!clientSnap.exists || clientSnap.get('role') !== 'client') {
    return response.status(404).json({ error: 'Client not found' });
  }

  let attachmentRef = null;
  if (attachmentId) {
    attachmentRef = getDocument('message_attachments', attachmentId);
    const attachment = await attachmentRef.get();
    if (!attachment.exists || Number(attachment.get('user_id')) !== userId ||
        Number(attachment.get('sender_id')) !== Number(request.auth.sub) ||
        attachment.get('message_id')) {
      return response.status(404).json({ error: 'Attachment not found' });
    }
  }

  const messageId = await allocateId('messages');
  const message = {
    id: messageId,
    user_id: userId,
    sender_id: Number(request.auth.sub),
    body: body || '',
    reply_to: replyTo || null,
    created_at: new Date()
  };
  await getCollection('messages').doc(String(messageId)).create(message);
  await notifyUserSafely({
    role: 'client',
    userId,
    eventKey: `message:${messageId}:created`,
    type: 'message',
    category: 'coaching',
    title: 'New message from your coach',
    message: 'Your coach sent you a message.',
    navigateTo: 'messages'
  });

  if (attachmentRef) await attachmentRef.set({ message_id: messageId, updated_at: new Date() }, { merge: true });

  response.status(201).json({ message: normalizeTimestamps(message) });
});

/* ═══════════════════════════════════════════════════════
   MESSAGES — upload attachment
   ═══════════════════════════════════════════════════════ */
router.post('/messages/:userId/attachments', chatUpload, async (request, response) => {
  if (!/^\d+$/.test(request.params.userId)) {
    return response.status(400).json({ error: 'Client id is invalid' });
  }
  if (!request.file) {
    return response.status(400).json({ error: 'No file uploaded' });
  }
  const userId = Number(request.params.userId);
  const clientSnap = await getDocument('users', userId).get();
  if (!clientSnap.exists || clientSnap.get('role') !== 'client') {
    return response.status(404).json({ error: 'Client not found' });
  }

  const attachmentId = await allocateId('message_attachments');
  const asset = await trackUpload(request.file, {
    scope: 'chat-attachment',
    ownerUserId: userId,
    uploadedBy: request.auth.sub
  });
  const attachment = {
    id: attachmentId,
    message_id: null,
    user_id: userId,
    sender_id: Number(request.auth.sub),
    original_name: asset.original_name,
    stored_name: null,
    mime_type: asset.mime_type,
    size_bytes: asset.bytes,
    upload_asset_id: asset.id,
    public_id: asset.public_id,
    cloudinary_asset_id: asset.cloudinary_asset_id,
    secure_url: asset.secure_url,
    resource_type: asset.resource_type,
    delivery_type: asset.delivery_type,
    format: asset.format,
    width: asset.width,
    height: asset.height,
    duration: asset.duration,
    url: `/api/admin/messages/attachments/${attachmentId}`,
    created_at: new Date()
  };
  try {
    await getCollection('message_attachments').doc(String(attachmentId)).create(attachment);
  } catch (error) {
    await cleanupUpload(asset.id).catch((cleanupError) => console.error('[uploads] Admin chat rollback pending:', cleanupError.code));
    throw error;
  }
  await attachUpload(asset.id, {
    ownerUserId: userId, uploadedBy: request.auth.sub, scope: 'chat-attachment',
    collection: 'message_attachments', recordId: attachmentId
  }).catch((error) => console.error('[uploads] Admin chat link tracking pending:', error.code));

  response.status(201).json({ attachment: normalizeTimestamps(attachment) });
});

router.get('/messages/attachments/:attachmentId', async (request, response) => {
  let attachment;
  if (/^\d+$/.test(request.params.attachmentId)) {
    const snapshot = await getDocument('message_attachments', request.params.attachmentId).get();
    attachment = snapshot.exists ? snapshot.data() : null;
  } else {
    const storedName = path.basename(request.params.attachmentId);
    const found = await listDocuments('message_attachments', {
      filters: [['stored_name', '==', storedName]], limit: 1
    });
    attachment = found[0] || null;
  }
  if (!attachment) return response.status(404).json({ error: 'Attachment not found' });
  if (attachment.upload_asset_id) {
    const asset = await getDocument('uploaded_assets', attachment.upload_asset_id).get();
    if (!asset.exists) return response.status(404).end();
    response.setHeader('Cache-Control', 'private, no-store');
    return response.redirect(302, privateDownloadUrl(asset.data()));
  }
  const storedName = path.basename(attachment.stored_name || '');
  const filePath = path.join(uploadsDir, storedName);
  try {
    await fs.access(filePath);
    response.sendFile(filePath);
  } catch {
    response.status(404).json({ error: 'Attachment not found' });
  }
});

router.delete('/messages/:userId/attachments/:attachmentId', async (request, response) => {
  if (!/^\d+$/.test(request.params.userId) || !/^\d+$/.test(request.params.attachmentId)) {
    return response.status(400).json({ error: 'Attachment id is invalid' });
  }
  const ref = getDocument('message_attachments', request.params.attachmentId);
  const snapshot = await ref.get();
  if (!snapshot.exists || Number(snapshot.get('user_id')) !== Number(request.params.userId) ||
      Number(snapshot.get('sender_id')) !== Number(request.auth.sub) || snapshot.get('message_id')) {
    return response.status(404).json({ error: 'Attachment not found' });
  }
  const attachment = snapshot.data();
  const assetId = attachment.cleanup_asset_id || attachment.upload_asset_id;
  if (!assetId) {
    const legacyPath = attachment.stored_name ? path.join(uploadsDir, path.basename(attachment.stored_name)) : null;
    if (legacyPath) await fs.unlink(legacyPath).catch((error) => { if (error.code !== 'ENOENT') throw error; });
    await ref.delete();
    return response.status(204).end();
  }
  await ref.set({ upload_asset_id: null, cleanup_asset_id: assetId, deletion_requested: true }, { merge: true });
  await cleanupUpload(assetId);
  await ref.delete();
  response.status(204).end();
});

/* ═══════════════════════════════════════════════════════
   MESSAGES — toggle emoji reaction
   ═══════════════════════════════════════════════════════ */
router.post('/messages/:messageId/reactions', async (request, response) => {
  const messageId = Number(request.params.messageId);
  const emoji = String(request.body.emoji || '').trim();
  if (!messageId || !emoji || emoji.length > 8) {
    return response.status(400).json({ error: 'Invalid message or emoji' });
  }
  const userId = Number(request.auth.sub);

  const existing = await listDocuments('message_reactions', {
    filters: [['message_id', '==', messageId], ['user_id', '==', userId], ['emoji', '==', emoji]],
    limit: 1
  });
  if (existing.length) {
    await getDocument('message_reactions', existing[0].id).delete();
    return response.json({ removed: true });
  }
  const id = await allocateId('message_reactions');
  await getCollection('message_reactions').doc(String(id)).create({
    id, message_id: messageId, user_id: userId, emoji, created_at: new Date()
  });
  return response.json({ added: true, reaction: { id, message_id: messageId, user_id: userId, emoji } });
});

/* ═══════════════════════════════════════════════════════
   MESSAGES — typing indicator
   ═══════════════════════════════════════════════════════ */
router.post('/messages/:userId/typing', async (request, response) => {
  const userId = Number(request.params.userId);
  if (!userId) return response.status(400).json({ error: 'Invalid user' });
  markTyping(userId, Number(request.auth.sub));
  response.json({ ok: true });
});

router.get('/messages/:userId/typing', async (request, response) => {
  const userId = Number(request.params.userId);
  response.json({ typing: isTyping(userId) });
});

/* ═══════════════════════════════════════════════════════
   EXPORT — /admin/export/:type?format=csv|json
   ═══════════════════════════════════════════════════════ */
router.get('/export/:type', async (request, response) => {
  const type = String(request.params.type).toLowerCase();
  const format = String(request.query.format || 'csv').toLowerCase();

  const exportable = {
    clients: { coll: 'users', filter: [['role', '==', 'client']] },
    bookings: { coll: 'bookings' },
    meals: { coll: 'meal_logs' },
    workouts: { coll: 'workout_logs' },
    progress: { coll: 'progress_entries' },
    messages: { coll: 'messages' }
  };
  const cfg = exportable[type];
  if (!cfg) return response.status(400).json({ error: 'Unknown export type' });

  let rows = await listDocuments(cfg.coll, {
    ...(cfg.filter ? { filters: cfg.filter } : {}),
    limit: 10000
  });
  rows = normalizeArray(rows);

  const status = String(request.query.status || '').trim();
  if (status && status !== 'all') rows = rows.filter(r => r.status === status);

  const q = String(request.query.q || '').trim().toLowerCase();
  if (q) {
    rows = rows.filter(r => {
      const hay = [r.name, r.email, r.clientName, r.clientEmail, r.service, r.meal_name, r.workout_name, r.body]
        .filter(Boolean).join(' ').toLowerCase();
      return hay.includes(q);
    });
  }

  const from = request.query.from ? new Date(request.query.from) : null;
  const to = request.query.to ? new Date(request.query.to) : null;
  if (from && !Number.isNaN(from.getTime())) {
    rows = rows.filter(r => {
      const t = parseTimestamp(r.requested_at || r.created_at || r.logged_at || r.completed_at);
      return t && t >= from;
    });
  }
  if (to && !Number.isNaN(to.getTime())) {
    rows = rows.filter(r => {
      const t = parseTimestamp(r.requested_at || r.created_at || r.logged_at || r.completed_at);
      return t && t <= to;
    });
  }

  if (format === 'json') {
    response.setHeader('Content-Type', 'application/json');
    response.setHeader('Content-Disposition', `attachment; filename="${type}-${Date.now()}.json"`);
    return response.send(JSON.stringify(rows, null, 2));
  }

  const preferred = ['id', 'name', 'email', 'role', 'user_id', 'clientName', 'service', 'status', 'requested_at', 'meal_name', 'calories', 'protein_g', 'logged_at', 'workout_name', 'duration_minutes', 'completed_at', 'weight_kg', 'body_fat_percent', 'recorded_at', 'sender_id', 'body', 'created_at'];
  const keySet = new Set(preferred);
  rows.forEach(r => Object.keys(r).forEach(k => keySet.add(k)));
  const cols = [...keySet].filter(k => rows.some(r => r[k] !== undefined));

  const escape = v => {
    const s = v == null ? '' : String(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [cols.join(',')];
  rows.forEach(r => lines.push(cols.map(c => escape(r[c])).join(',')));
  const csv = lines.join('\r\n');

  response.setHeader('Content-Type', 'text/csv; charset=utf-8');
  response.setHeader('Content-Disposition', `attachment; filename="${type}-${Date.now()}.csv"`);
  response.send('\uFEFF' + csv);
});

module.exports = router;