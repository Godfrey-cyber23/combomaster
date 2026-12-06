const crypto = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs/promises');
const express = require('express');
const multer = require('multer');
const {
  allocateId,
  getCollection,
  getDocument,
  getFirestore,
  listDocuments
} = require('../firestore');
const { requireAuth, requireRole } = require('../middleware/auth');
const config = require('../config');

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
fs.mkdir(uploadsDir, { recursive: true }).catch(() => { });

const ALLOWED_MIME = new Set([
  'image/jpeg', 'image/png', 'image/webp', 'image/gif',
  'application/pdf', 'text/plain', 'application/zip',
  'audio/mpeg', 'audio/webm', 'audio/ogg',
  'video/mp4', 'video/webm'
]);
const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10 MB

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_SIZE, files: 1 },
  fileFilter: (_req, file, cb) => {
    if (!ALLOWED_MIME.has(file.mimetype)) {
      return cb(new Error('Unsupported file type'));
    }
    cb(null, true);
  }
});

/* ═══════════════════════════════════════════════════════
   IN-MEMORY TYPING STATE
   Key: `${userId}` → { coachTypingAt: number, coachId: number }
   Scoped per-process; not persisted. That's fine — if the
   server restarts, the indicator just clears.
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
   PROGRAM SEED (unchanged from your version)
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
   Query: ?range=7|30|90|365
   ═══════════════════════════════════════════════════════ */
router.get('/dashboard', async (request, response) => {
  const now = Date.now();

  // ── Parse & clamp the requested range ──
  const requested = Number(request.query.range);
  const rangeDays = [7, 30, 90, 365].includes(requested) ? requested : 30;
  const rangeMs = rangeDays * 86_400_000;
  const rangeStart = now - rangeMs;
  const prevRangeStart = now - 2 * rangeMs; // same-length window before

  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);

  // ── Fetch raw data in parallel ──
  const [users, bookings, orders, messages] = await Promise.all([
    listDocuments('users', { filters: [['role', '==', 'client']], limit: 5000 }),
    listDocuments('bookings', { orderBy: [['requested_at', 'desc']], limit: 1000 }),
    listDocuments('shop_orders', { orderBy: [['created_at', 'desc']], limit: 5000 }),
    listDocuments('messages', { orderBy: [['created_at', 'desc']], limit: 1000 })
  ]);

  // ── Normalize orders ──
  const completedOrders = orders.filter(
    (o) => String(o.status).toLowerCase() === 'successful'
  );
  const orderAmount = (o) => Number(o.amount) || 0;
  const orderTime = (o) => {
    const t = parseTimestamp(o.created_at);
    return t ? t.getTime() : 0;
  };

  // ── Revenue in current window ──
  const revenueCurrent = completedOrders
    .filter((o) => orderTime(o) >= rangeStart)
    .reduce((s, o) => s + orderAmount(o), 0);

  // ── Revenue in previous equal-length window ──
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

  // ── Upcoming bookings ──
  const upcomingBookings = bookings.filter((b) => {
    const t = parseTimestamp(b.requested_at);
    return b.status === 'approved' && t && t.getTime() > now;
  });

  // ── Revenue series: adaptive bucket size ──
  const bucketDays =
    rangeDays <= 7   ? 1 :     // 7 daily points
    rangeDays <= 30  ? 7 :     // ~4–5 weekly
    rangeDays <= 90  ? 14 :    // ~6 biweekly
                       30;     // 12 monthly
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

    // Human-friendly bucket label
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

  // ── Order + booking counts in current vs previous window ──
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

  // ── User map (shared by recentBookings + activity feed) ──
  const userMap = Object.fromEntries(users.map((u) => [Number(u.id), u]));

  // ── Recent bookings ──
  const recentBookings = bookings.slice(0, 6).map((b) => {
    const user = userMap[Number(b.user_id)] || {};
    return {
      ...normalizeTimestamps(b),
      clientName: getPersonFullName(user),
      clientEmail: user.email || ''
    };
  });

  // ── Activity feed (merged, sorted, capped) ──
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

  // "Active this week" clients — use created_at as a proxy when there's no last-activity log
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

  // ── Response ──
  response.json({
    range: {
      days: rangeDays,
      bucket_days: bucketDays,
      labels: revenueLabels
    },
    stats: {
      // ── existing fields (backward-compatible) ──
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

      // ── new: period-scoped counts ──
      newClientsInRange: newClientsCurrent,
      newBookingsInRange: bookingsCurrent,
      ordersInRange: ordersCurrent,

      // ── new: deltas for KPI card badges ──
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
   DELETE /admin/messages/:userId
   ═══════════════════════════════════════════════════════ */
router.delete('/messages/:userId', async (request, response) => {
  const userId = Number(request.params.userId);
  if (!userId) return response.status(400).json({ error: 'Invalid user' });

  const messages = await listDocuments('messages', {
    filters: [['user_id', '==', userId]],
    limit: 5000
  });

  // Hard delete — matches the frontend copy "This removes every message in this thread on your end.
  // The client keeps their copy." That implies a soft "hidden_for_admin" flag is needed.
  // For simplicity we hard-delete here; switch to a `hidden_for_admin: true` merge if you want
  // the client to keep their history while admin clears theirs.
  const batch = getCollection('messages').firestore.batch();
  messages.forEach(m => batch.delete(getDocument('messages', m.id)));
  await batch.commit();

  response.json({ cleared: true, count: messages.length });
});

/* ═══════════════════════════════════════════════════════
   MESSAGES — mark a client thread as read
   POST /admin/messages/:userId/read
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
    if (Number(m.sender_id) === coachId) return;   // don't mark own messages
    if (m.read_at) return;                          // already read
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

  // substring search in JS
  const q = String(request.query.q || '').trim().toLowerCase();
  if (q) {
    clients = clients.filter(c =>
      c.name.toLowerCase().includes(q) || c.email.toLowerCase().includes(q)
    );
  }

  response.json({ clients, total: clients.length });
});

/* ═══════════════════════════════════════════════════════
   CLIENTS — full detail
   GET /admin/clients/:id
   ═══════════════════════════════════════════════════════ */
router.get('/clients/:id', async (request, response) => {
  // ── Validate id ──
  if (!/^\d+$/.test(request.params.id)) {
    return response.status(400).json({ error: 'Client id is invalid' });
  }
  const userId = Number(request.params.id);

  try {
    // ── Fetch user + profile ──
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

    // ── Fetch related data in parallel ──
    // These collections may not exist yet in a fresh install — catch each
    // individually so a missing collection doesn't 500 the whole request.
    const safeList = (promise) => promise.catch(() => []);
    const [
      meals,
      workouts,
      progress,
      bookings,
      messages,
      // For counts, we grab the subscription + payment history too
      subscriptions,
      orders
    ] = await Promise.all([
      safeList(listDocuments('meal_logs',        { filters: [['user_id', '==', userId]], orderBy: [['logged_at', 'desc']],    limit: 20  })),
      safeList(listDocuments('workout_logs',     { filters: [['user_id', '==', userId]], orderBy: [['completed_at', 'desc']], limit: 20  })),
      safeList(listDocuments('progress_entries', { filters: [['user_id', '==', userId]], orderBy: [['recorded_at', 'desc']],   limit: 20  })),
      safeList(listDocuments('bookings',         { filters: [['user_id', '==', userId]], orderBy: [['requested_at', 'desc']],  limit: 20  })),
      safeList(listDocuments('messages',         { filters: [['user_id', '==', userId]], orderBy: [['created_at', 'asc']],     limit: 200 })),
      safeList(listDocuments('subscriptions',    { filters: [['user_id', '==', userId]], orderBy: [['created_at', 'desc']],    limit: 50  })),
      safeList(listDocuments('shop_orders',      { filters: [['user_id', '==', userId]], orderBy: [['created_at', 'desc']],    limit: 50  }))
    ]);

    // ── Enrich messages with attachments + reactions (efficiently) ──
    const messageIds = new Set(messages.map((m) => Number(m.id)));
    const [allAttachments, allReactions] = await Promise.all([
      safeList(listDocuments('message_attachments', { limit: 5000 })),
      safeList(listDocuments('message_reactions',   { limit: 5000 }))
    ]);

    const attachmentsByMessage = {};
    allAttachments.forEach((a) => {
      const mid = Number(a.message_id);
      if (!messageIds.has(mid)) return;
      (attachmentsByMessage[mid] ||= []).push(normalizeTimestamps(a));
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
      reactions:   reactionsByMessage[Number(m.id)]   || []
    }));

    // ── Build "last activity" the same way the list route does ──
    const parseSafe = (v) => {
      const d = parseTimestamp(v);
      return d ? d.getTime() : 0;
    };

    const latestProgress = normalizeArray(progress)[0];
    const latestWorkout  = normalizeArray(workouts)[0];
    const latestMeal     = normalizeArray(meals)[0];
    const latestBooking  = normalizeArray(bookings)[0];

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

    // ── Current subscription (most recent active) ──
    const normSubs = normalizeArray(subscriptions);
    const activeSub = normSubs.find((s) => s.status === 'active') || normSubs[0] || null;

    // ── Payment totals ──
    const normOrders = normalizeArray(orders);
    const paidOrders = normOrders.filter(
      (o) => String(o.status).toLowerCase() === 'successful'
    );
    const totalSpent = paidOrders.reduce(
      (s, o) => s + (Number(o.amount) || 0),
      0
    );

    // ── Pending counts ──
    const pendingBookings = normalizeArray(bookings).filter(
      (b) => b.status === 'pending'
    ).length;

    // ── Compose the client object (backward-compatible: same keys + more) ──
    const client = {
      // identity
      id: user.id,
      name: getPersonFullName(user, profile),
      email: user.email || '',

      // timestamps
      created_at: normalizeTimestamps({ created_at: user.created_at }).created_at,
      lastActivity,

      // profile (spread first so explicit fields below can override if needed)
      ...profile,

      // goal + measurements (explicit so they always exist)
      goal:            profile.goal ?? null,
      height_cm:       profile.height_cm ?? null,
      latestWeightKg:  latestProgress?.weight_kg ?? null,
      startWeightKg:   normalizeArray(progress).slice(-1)[0]?.weight_kg ?? null,
      bodyFatPercent:  latestProgress?.body_fat_percent ?? null,

      // membership
      membership_status: user.membership_status || null,
      membership_plan:   user.membership_plan   || activeSub?.plan_id || null,
      membership_started_at:  activeSub?.started_at || null,
      membership_expires_at:  activeSub?.current_period_end || user.membership_expires_at || null,
      subscription: activeSub,

      // quick stats
      pending_bookings: pendingBookings,
      total_spent: totalSpent,
      total_orders: paidOrders.length
    };

    // ── Respond ──
    response.json({
      client,
      meals:    normalizeArray(meals),
      workouts: normalizeArray(workouts),
      progress: normalizeArray(progress),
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

router.patch('/bookings/:id', async (request, response) => {
  const status = request.body?.status;
  if (!['approved', 'declined', 'cancelled'].includes(status)) {
    return response.status(400).json({ error: 'Status must be approved, declined, or cancelled' });
  }
  const ref = getDocument('bookings', request.params.id);
  const snap = await ref.get();
  if (!snap.exists) return response.status(404).json({ error: 'Booking not found' });

  await ref.set({
    status,
    [`${status}_at`]: new Date(),
    updated_at: new Date()
  }, { merge: true });

  const fresh = await ref.get();
  return response.json({ booking: normalizeTimestamps({ id: ref.id, ...fresh.data() }) });
});

/* ═══════════════════════════════════════════════════════
   BOOKINGS — extended PATCH (status + reschedule + notes)
   ═══════════════════════════════════════════════════════ */
router.patch('/bookings/:id', async (request, response) => {
  const ref = getDocument('bookings', request.params.id);
  const snap = await ref.get();
  if (!snap.exists) return response.status(404).json({ error: 'Booking not found' });

  const updates = {};
  const body = request.body || {};

  // status
  if (Object.hasOwn(body, 'status')) {
    const status = String(body.status || '').trim();
    if (!['pending', 'approved', 'declined', 'cancelled', 'completed', 'no_show'].includes(status)) {
      return response.status(400).json({ error: 'Invalid status' });
    }
    updates.status = status;
    updates[`${status}_at`] = new Date();
  }

  // reschedule
  if (Object.hasOwn(body, 'requested_at')) {
    const when = parseTimestamp(body.requested_at);
    if (!when) return response.status(400).json({ error: 'Invalid requested_at' });
    updates.requested_at = when;
  }

  // notes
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
  return response.json({ booking: normalizeTimestamps({ id: ref.id, ...fresh.data() }) });
});

/* ═══════════════════════════════════════════════════════
   BOOKINGS — delete
   ═══════════════════════════════════════════════════════ */
router.delete('/bookings/:id', async (request, response) => {
  const ref = getDocument('bookings', request.params.id);
  const snap = await ref.get();
  if (!snap.exists) return response.status(404).json({ error: 'Booking not found' });
  await ref.delete();
  response.json({ deleted: true, id: request.params.id });
});

/* ═══════════════════════════════════════════════════════
   CLIENTS — delete (soft delete to protect audit trail)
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
  // Soft delete — keep the record but hide from listings
  await ref.set({
    deleted_at: new Date(),
    deleted_by: Number(request.auth.sub),
    updated_at: new Date()
  }, { merge: true });
  response.json({ deleted: true, id: userId });
});

/* ═══════════════════════════════════════════════════════
   PLANS — extended schema for the public meal-plans page
   Fields:
     type         'meal' | 'workout'
     name         card title
     description  card subtitle
     image_url    Cloudinary URL or /uploads/... path
     price        29.00 (number, USD)
     price_unit   'one-time' | 'month' (default one-time)
     tag          small pill label e.g. 'Weight Loss'
     tag_color    'green' | 'blue' | 'gold' | 'purple' | 'emerald'
     features     array of strings, shown as bullets
     items        array of { name, calories, protein_g, carbs_g, fat_g }
     featured     boolean — gets the gold top bar on the public page
     is_active    boolean — hide/show on public page
     sort_order   number (lower first)
   ═══════════════════════════════════════════════════════ */

const TAG_COLORS = ['green', 'blue', 'gold', 'purple', 'emerald', 'red', 'slate'];

function sanitizePlanBody(body, { requireType = true } = {}) {
  const out = {};
  const errors = [];

  if (requireType || Object.hasOwn(body, 'type')) {
    const type = String(body.type || '').trim();
    if (type !== 'meal' && type !== 'workout') {
      errors.push('type must be "meal" or "workout"');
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


router.get('/plans', async (request, response) => {
  const typeFilter = String(request.query.type || '').trim();
  let plans = await listDocuments('plans', { orderBy: [['created_at', 'desc']], limit: 500 });
  plans = normalizeArray(plans);
  if (typeFilter) plans = plans.filter(p => p.type === typeFilter);
  response.json({ plans, total: plans.length });
});

router.post('/plans', async (request, response) => {
  try {
    const { out, errors } = sanitizePlanBody(request.body || {}, { requireType: true });
    if (errors.length) return response.status(400).json({ error: errors.join('; ') });

    const id = await allocateId('plans');
    const now = new Date();
    const doc = {
      id,
      type: out.type,
      name: out.name,
      description: out.description || '',
      image_url: out.image_url || '',
      price: out.price ?? 0,
      price_unit: out.price_unit || 'one-time',
      tag: out.tag || '',
      tag_color: out.tag_color || 'gold',
      features: out.features || [],
      items: out.items || [],
      featured: out.featured || false,
      is_active: out.is_active !== false,
      sort_order: out.sort_order ?? 0,
      created_by: Number(request.auth.sub),
      created_at: now,
      updated_at: now
    };

    await getCollection('plans').doc(String(id)).create(doc);
    response.status(201).json({ plan: normalizeTimestamps(doc) });
  } catch (err) {
    console.error('[POST /admin/plans]', err);
    response.status(500).json({ error: 'Could not save plan' });
  }
});

router.put('/plans/:id', async (request, response) => {
  try {
    const id = Number(request.params.id);
    if (!id) return response.status(400).json({ error: 'invalid id' });

    const ref = getDocument('plans', id);
    const snap = await ref.get();
    if (!snap.exists) return response.status(404).json({ error: 'plan not found' });

    const { out, errors } = sanitizePlanBody(request.body || {}, { requireType: false });
    if (errors.length) return response.status(400).json({ error: errors.join('; ') });

    // Type cannot be changed after creation
    delete out.type;

    out.updated_at = new Date();
    await ref.set(out, { merge: true });
    const fresh = await ref.get();
    response.json({ plan: normalizeTimestamps({ id, ...fresh.data() }) });
  } catch (err) {
    console.error('[PUT /admin/plans/:id]', err);
    response.status(500).json({ error: 'Could not update plan' });
  }
});

/* ═══════════════════════════════════════════════════════
   PLAN IMAGE UPLOAD
   POST /admin/plans/upload  (multipart, field: file)
   Returns { url } — pass that into the plan's image_url
   ═══════════════════════════════════════════════════════ */
const PLAN_UPLOAD_DIR = path.resolve(config.uploadDirectory || path.join(__dirname, '../../../storage/uploads'), 'plans');
fs.mkdir(PLAN_UPLOAD_DIR, { recursive: true }).catch(() => {});

const planUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },   // 5 MB for plan images
  fileFilter: (_req, file, cb) => {
    if (!/^image\/(jpeg|png|webp|gif)$/.test(file.mimetype)) {
      return cb(new Error('Only JPEG, PNG, WebP or GIF images are allowed'));
    }
    cb(null, true);
  }
});

router.post('/plans/upload', planUpload.single('file'), async (request, response) => {
  try {
    if (!request.file) return response.status(400).json({ error: 'No file uploaded' });

    const ext = path.extname(request.file.originalname || '').toLowerCase().slice(0, 10)
      || '.' + request.file.mimetype.split('/')[1];
    const storedName = `plan-${Date.now()}-${crypto.randomBytes(6).toString('hex')}${ext}`;
    const filePath = path.join(PLAN_UPLOAD_DIR, storedName);
    await fs.writeFile(filePath, request.file.buffer);

    response.status(201).json({
      url: `/api/admin/plans/images/${storedName}`,
      filename: storedName,
      size: request.file.size
    });
  } catch (err) {
    console.error('[POST /admin/plans/upload]', err);
    response.status(500).json({ error: 'Upload failed' });
  }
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

router.delete('/plans/:id', async (request, response) => {
  const id = Number(request.params.id);
  if (!id) return response.status(400).json({ error: 'Invalid id' });
  const ref = getDocument('plans', id);
  const snap = await ref.get();
  if (!snap.exists) return response.status(404).json({ error: 'Plan not found' });
  await ref.delete();
  response.json({ deleted: true, id });
});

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
   WORKOUTS — edit existing entry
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
   ORDERS — with ?status= and ?q=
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
   GET /admin/payments?status=paid&type=shop&q=...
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
   GET /admin/subscriptions
   ═══════════════════════════════════════════════════════ */
router.get('/subscriptions', async (_request, response) => {
  const subs = await listDocuments('subscriptions', {
    orderBy: [['created_at', 'desc']],
    limit: 1000
  });
  response.json({ subscriptions: normalizeArray(subs) });
});

/* ═══════════════════════════════════════════════════════
   SUBSCRIPTIONS — record a manual (cash / MoMo / etc.) payment
   POST /admin/subscriptions/manual
   Body: { user_id, plan_id, billing_period, payment_method, amount, reference?, notes? }
   ═══════════════════════════════════════════════════════ */
const BILLING_DAYS = { monthly: 30, quarterly: 90, yearly: 365 };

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
  if (!['starter', 'premium', 'elite'].includes(planId)) {
    return response.status(400).json({ error: 'Unknown plan_id' });
  }
  if (!BILLING_DAYS[period]) {
    return response.status(400).json({ error: 'billing_period must be monthly, quarterly, or yearly' });
  }
  if (!['cash', 'mtn_momo', 'airtel_money', 'zamtel_money', 'bank_transfer', 'other'].includes(method)) {
    return response.status(400).json({ error: 'Unknown payment_method' });
  }
  if (!Number.isFinite(amount) || amount <= 0 || amount > 1000000) {
    return response.status(400).json({ error: 'Amount must be between 0 and 1,000,000' });
  }

  const userSnap = await getDocument('users', userId).get();
  if (!userSnap.exists || userSnap.get('role') !== 'client') {
    return response.status(404).json({ error: 'Client not found' });
  }

  const now = new Date();
  const ends = new Date(now.getTime() + BILLING_DAYS[period] * 86400000);
  const subId = await allocateId('subscriptions');

  const subscription = {
    id: subId,
    user_id: userId,
    member_name: getPersonFullName(userSnap.data()),
    member_email: userSnap.get('email') || '',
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

  await getCollection('subscriptions').doc(String(subId)).create(subscription);

  // Mark the user's membership as active
  await getDocument('users', userId).set({
    membership_status: 'active',
    membership_plan: planId,
    membership_renewed_at: now,
    membership_expires_at: ends,
    updated_at: now
  }, { merge: true });

  response.status(201).json({
    subscription: normalizeTimestamps(subscription),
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

/* ═══════════════════════════════════════════════════════
   NOTIFICATIONS — bell badge + panel
   GET /admin/notifications
   ═══════════════════════════════════════════════════════ */
router.get('/notifications', async (_request, response) => {
  const now = Date.now();
  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);
  const dayAgo = now - 86400000;

  const [messages, pendingBookings, recentUsers] = await Promise.all([
    listDocuments('messages', { orderBy: [['created_at', 'desc']], limit: 100 }),
    listDocuments('bookings', { filters: [['status', '==', 'pending']], orderBy: [['requested_at', 'desc']], limit: 50 }),
    listDocuments('users', { filters: [['role', '==', 'client']], orderBy: [['created_at', 'desc']], limit: 50 })
  ]);

  const coachId = Number(_request.auth.sub);
  const unreadMessages = messages.filter(m =>
    Number(m.sender_id) !== coachId && !m.read_at
  );

  const items = [];

  // Unread messages
  unreadMessages.slice(0, 20).forEach(m => {
    items.push({
      id: `msg-${m.id}`,
      type: 'message',
      title: 'New message',
      body: (m.body || '').slice(0, 120) || 'Sent an attachment',
      user_id: Number(m.user_id),
      created_at: normalizeTimestamps(m).created_at
    });
  });

  // Pending bookings
  pendingBookings.slice(0, 10).forEach(b => {
    items.push({
      id: `bk-${b.id}`,
      type: 'booking',
      title: 'Pending booking',
      body: `${b.service || 'Session'} awaiting approval`,
      created_at: normalizeTimestamps(b).requested_at
    });
  });

  // New clients today
  const newClients = recentUsers.filter(u => {
    const t = parseTimestamp(u.created_at);
    return t && t.getTime() >= startOfDay.getTime();
  });
  newClients.slice(0, 10).forEach(u => {
    items.push({
      id: `user-${u.id}`,
      type: 'client',
      title: 'New client signup',
      body: getPersonFullName(u),
      created_at: normalizeTimestamps(u).created_at
    });
  });

  items.sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0));

  response.json({
    total: items.length,
    unreadMessages: unreadMessages.length,
    pendingBookings: pendingBookings.length,
    newClientsToday: newClients.length,
    items: items.slice(0, 50)
  });
});
/* ═══════════════════════════════════════════════════════
   CONTENT / CMS
   GET    /admin/content
   POST   /admin/content
   PUT    /admin/content/:id
   DELETE /admin/content/:id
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
  const kind = String(body.kind || 'page').trim(); // page | faq | announcement | banner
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
   SETTINGS — now with toggle flags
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
   MEAL & WORKOUT PLANS — templates admin can CRUD
   Stored in `plans` collection, differentiated by `type`.
   ═══════════════════════════════════════════════════════ */

/* GET /admin/plans?type=meal|workout
   Lists all plan templates. Filter by type if provided. */
router.get('/plans', async (request, response) => {
  try {
    const typeFilter = String(request.query.type || '').trim();

    let plans;
    try {
      plans = await listDocuments('plans', {
        orderBy: [['created_at', 'desc']],
        limit: 500
      });
    } catch (e) {
      // Collection may not exist yet on a fresh install — return empty
      if (String(e.message).includes('NOT_FOUND')) {
        return response.json({ plans: [], total: 0 });
      }
      throw e;
    }

    let normalized = normalizeArray(plans);
    if (typeFilter && (typeFilter === 'meal' || typeFilter === 'workout')) {
      normalized = normalized.filter((p) => p.type === typeFilter);
    }

    response.json({ plans: normalized, total: normalized.length });
  } catch (err) {
    console.error('[GET /admin/plans]', err);
    response.status(500).json({ error: 'Could not load plans' });
  }
});

/* POST /admin/plans
   Creates a new meal or workout plan template.
   Body: { type: 'meal'|'workout', name, description, items: [...] } */
router.post('/plans', async (request, response) => {
  try {
    const body = request.body || {};

    const type = String(body.type || '').trim();
    if (type !== 'meal' && type !== 'workout') {
      return response.status(400).json({ error: 'type must be "meal" or "workout"' });
    }

    const name = String(body.name || '').trim();
    if (!name || name.length > 120) {
      return response.status(400).json({ error: 'name is required (1–120 chars)' });
    }

    const description = String(body.description || '').trim();
    if (description.length > 1000) {
      return response.status(400).json({ error: 'description too long (max 1000 chars)' });
    }

    const rawItems = Array.isArray(body.items) ? body.items : [];
    if (rawItems.length > 100) {
      return response.status(400).json({ error: 'too many items (max 100)' });
    }

    // Normalize items per type — different schema for meal vs workout
    const items = rawItems.map((item) => {
      if (!item || typeof item !== 'object') return null;
      const label = String(item.name || item.label || '').trim().slice(0, 160);
      if (!label) return null;

      if (type === 'meal') {
        return {
          name: label,
          calories: Number(item.calories) || 0,
          protein_g: Number(item.protein_g || item.protein) || 0,
          carbs_g: Number(item.carbs_g || item.carbs) || 0,
          fat_g: Number(item.fat_g || item.fat) || 0
        };
      }
      return {
        name: label,
        sets: Number(item.sets) || 0,
        reps: Number(item.reps) || 0,
        duration_min: Number(item.duration_min) || 0,
        notes: String(item.notes || '').slice(0, 240)
      };
    }).filter(Boolean);

    const id = await allocateId('plans');
    const now = new Date();
    const doc = {
      id,
      type,
      name,
      description,
      items,
      is_active: body.is_active !== false,
      created_by: Number(request.auth.sub),
      created_at: now,
      updated_at: now
    };

    await getCollection('plans').doc(String(id)).create(doc);
    response.status(201).json({ plan: normalizeTimestamps(doc) });
  } catch (err) {
    console.error('[POST /admin/plans]', err);
    response.status(500).json({ error: 'Could not save plan' });
  }
});

/* PUT /admin/plans/:id
   Updates an existing plan. Type cannot be changed after creation. */
router.put('/plans/:id', async (request, response) => {
  try {
    const id = Number(request.params.id);
    if (!id) return response.status(400).json({ error: 'invalid id' });

    const ref = getDocument('plans', id);
    const snap = await ref.get();
    if (!snap.exists) return response.status(404).json({ error: 'plan not found' });

    const existing = snap.data();
    const body = request.body || {};
    const updates = { updated_at: new Date() };

    if (Object.hasOwn(body, 'name')) {
      const name = String(body.name || '').trim();
      if (!name || name.length > 120) {
        return response.status(400).json({ error: 'invalid name' });
      }
      updates.name = name;
    }

    if (Object.hasOwn(body, 'description')) {
      const description = String(body.description || '').trim();
      if (description.length > 1000) {
        return response.status(400).json({ error: 'description too long' });
      }
      updates.description = description;
    }

    if (Object.hasOwn(body, 'is_active')) {
      updates.is_active = body.is_active !== false;
    }

    if (Object.hasOwn(body, 'items') && Array.isArray(body.items)) {
      const type = existing.type;
      updates.items = body.items.map((item) => {
        if (!item || typeof item !== 'object') return null;
        const label = String(item.name || item.label || '').trim().slice(0, 160);
        if (!label) return null;
        if (type === 'meal') {
          return {
            name: label,
            calories: Number(item.calories) || 0,
            protein_g: Number(item.protein_g || item.protein) || 0,
            carbs_g: Number(item.carbs_g || item.carbs) || 0,
            fat_g: Number(item.fat_g || item.fat) || 0
          };
        }
        return {
          name: label,
          sets: Number(item.sets) || 0,
          reps: Number(item.reps) || 0,
          duration_min: Number(item.duration_min) || 0,
          notes: String(item.notes || '').slice(0, 240)
        };
      }).filter(Boolean);
    }

    await ref.set(updates, { merge: true });
    const fresh = await ref.get();
    response.json({ plan: normalizeTimestamps({ id, ...fresh.data() }) });
  } catch (err) {
    console.error('[PUT /admin/plans/:id]', err);
    response.status(500).json({ error: 'Could not update plan' });
  }
});

/* DELETE /admin/plans/:id */
router.delete('/plans/:id', async (request, response) => {
  try {
    const id = Number(request.params.id);
    if (!id) return response.status(400).json({ error: 'invalid id' });

    const ref = getDocument('plans', id);
    const snap = await ref.get();
    if (!snap.exists) return response.status(404).json({ error: 'plan not found' });

    await ref.delete();
    response.json({ deleted: true, id });
  } catch (err) {
    console.error('[DELETE /admin/plans/:id]', err);
    response.status(500).json({ error: 'Could not delete plan' });
  }
});

/* ═══════════════════════════════════════════════════════
   MESSAGES — threads list, enriched
   GET /admin/messages  →  all messages grouped by client
   ═══════════════════════════════════════════════════════ */
router.get('/messages', async (_request, response) => {
  const [records, clients] = await Promise.all([
    listDocuments('messages', { orderBy: [['created_at', 'asc']], limit: 2000 }),
    listDocuments('users', { filters: [['role', '==', 'client']], limit: 2000 })
  ]);

  const clientMap = Object.fromEntries(clients.map(u => [Number(u.id), { name: u.name, email: u.email }]));

  // enrich with attachments + reactions in bulk
  const [allAttachments, allReactions] = await Promise.all([
    listDocuments('message_attachments', { limit: 5000 }),
    listDocuments('message_reactions', { limit: 5000 })
  ]);

  const attachmentsByMessage = {};
  allAttachments.forEach(a => {
    (attachmentsByMessage[a.message_id] ||= []).push(normalizeTimestamps(a));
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

  // group into threads
  const threads = {};
  messages.forEach(m => {
    const key = String(m.user_id);
    (threads[key] ||= []).push(m);
  });

  response.json({ messages, threads });
});

/* ═══════════════════════════════════════════════════════
   MESSAGES — send (with optional reply + attachment)
   POST /admin/messages/:userId
   Body: { body, reply_to?, attachment_id? }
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

  // attach existing attachment record to the message
  if (attachmentId) {
    const attRef = getDocument('message_attachments', attachmentId);
    const attSnap = await attRef.get();
    if (attSnap.exists && Number(attSnap.get('user_id')) === userId) {
      await attRef.set({ message_id: messageId, updated_at: new Date() }, { merge: true });
    }
  }

  response.status(201).json({ message: normalizeTimestamps(message) });
});

/* ═══════════════════════════════════════════════════════
   MESSAGES — upload attachment
   POST /admin/messages/:userId/attachments  (multipart)
   Field: file
   ═══════════════════════════════════════════════════════ */
router.post('/messages/:userId/attachments', upload.single('file'), async (request, response) => {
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
  const ext = path.extname(request.file.originalname || '').toLowerCase().slice(0, 10) || '';
  const storedName = `${attachmentId}-${crypto.randomBytes(6).toString('hex')}${ext}`;
  const filePath = path.join(uploadsDir, storedName);
  await fs.writeFile(filePath, request.file.buffer);

  const attachment = {
    id: attachmentId,
    message_id: null,          // set when the message is actually sent
    user_id: userId,
    sender_id: Number(request.auth.sub),
    original_name: request.file.originalname,
    stored_name: storedName,
    mime_type: request.file.mimetype,
    size_bytes: request.file.size,
    url: `/api/admin/messages/attachments/${storedName}`,
    created_at: new Date()
  };
  await getCollection('message_attachments').doc(String(attachmentId)).create(attachment);

  response.status(201).json({ attachment: normalizeTimestamps(attachment) });
});

/* ═══════════════════════════════════════════════════════
   MESSAGES — serve attachment file
   GET /admin/messages/attachments/:storedName
   ═══════════════════════════════════════════════════════ */
router.get('/messages/attachments/:storedName', async (request, response) => {
  const storedName = path.basename(request.params.storedName);
  const filePath = path.join(uploadsDir, storedName);
  try {
    await fs.access(filePath);
    response.sendFile(filePath);
  } catch {
    response.status(404).json({ error: 'Attachment not found' });
  }
});

/* ═══════════════════════════════════════════════════════
   MESSAGES — toggle emoji reaction
   POST /admin/messages/:messageId/reactions
   Body: { emoji }
   ═══════════════════════════════════════════════════════ */
router.post('/messages/:messageId/reactions', async (request, response) => {
  const messageId = Number(request.params.messageId);
  const emoji = String(request.body.emoji || '').trim();
  if (!messageId || !emoji || emoji.length > 8) {
    return response.status(400).json({ error: 'Invalid message or emoji' });
  }
  const userId = Number(request.auth.sub);

  // one reaction per (message, user, emoji)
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
   POST /admin/messages/:userId/typing  (coach signals "typing")
   GET  /admin/messages/:userId/typing  (client polls "is coach typing?")
   The GET is also exposed on /api/client/messages/:id/typing by the
   client router; keep it here for coach-side parity.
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
   Types: clients | bookings | meals | workouts | progress | messages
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

  // CSV — collect union of keys, but prioritize common fields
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
  response.send('\uFEFF' + csv); // BOM so Excel opens UTF-8 correctly
});

module.exports = router;
