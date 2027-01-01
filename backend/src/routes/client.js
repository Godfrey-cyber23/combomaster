const express = require('express');
const path = require('node:path');
const fs = require('node:fs/promises');
const { allocateId, getCollection, getDocument, listDocuments } = require('../firestore');
const { requireAuth, requireRole } = require('../middleware/auth');
const { requireMembership } = require('../middleware/membership');
const { getCurrentSubscription } = require('../services/subscriptions');
const config = require('../config');
const { attachUpload, cleanupUpload, privateDownloadUrl, publicUploadFields, trackUpload } = require('../services/cloudinary-uploads');
const { createUploadMiddleware } = require('../services/upload-policy');
const { clearChatForUser } = require('../services/chat-cleanup');
const {
  adaptPlanForMember,
  createMemberRecordIdempotently,
  isIdempotencyKey,
  summarizeWeeklyActivity,
  validateGoalInput,
  validateProgressInput,
  validateWorkoutInput
} = require('../services/member-fitness');
const {
  notifyAdminsSafely,
  notifyUserSafely,
  registerNotificationRoutes
} = require('../services/notifications');

const router = express.Router();
router.use(requireAuth, requireRole('client'));
router.use(['/meals', '/workouts', '/progress', '/bookings', '/plans', '/checkins', '/messages', '/goals', '/weekly-summary'], requireMembership);

/* ═══════════════════════════════════════════════════════
   FILE UPLOADS (attachments)
   ═══════════════════════════════════════════════════════ */
const uploadsDir = path.resolve(
  config.uploadDirectory || path.join(__dirname, '../../../storage/uploads'),
  'messages'
);
const chatUpload = createUploadMiddleware('chat-attachment');
const avatarUpload = createUploadMiddleware('profile-avatar');
const progressPhotoUpload = createUploadMiddleware('progress-photo');

/* ═══════════════════════════════════════════════════════
   TYPING STATE — in-memory, per-process
   Coach polls GET /api/admin/messages/:userId/typing
   ═══════════════════════════════════════════════════════ */
const typingState = new Map();
const TYPING_TTL_MS = 5000;

function markTyping(userId, whoId) {
  typingState.set(Number(userId), { whoId, until: Date.now() + TYPING_TTL_MS });
}
function isTyping(userId) {
  const entry = typingState.get(Number(userId));
  if (!entry) return false;
  if (entry.until < Date.now()) { typingState.delete(Number(userId)); return false; }
  return true;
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
    const value = out[key];
    if (!value) continue;
    if (typeof value === 'string') continue;
    if (value instanceof Date) { out[key] = value.toISOString(); continue; }
    if (typeof value.toDate === 'function') out[key] = value.toDate().toISOString();
    else if (typeof value._seconds === 'number') out[key] = new Date(value._seconds * 1000).toISOString();
    else if (typeof value.seconds === 'number') out[key] = new Date(value.seconds * 1000).toISOString();
  }
  return out;
}

const normalizeArray = (rows) => Array.isArray(rows) ? rows.map(normalizeTimestamps) : [];
function safeProgressEntry(entry) {
  const {
    photo_asset_id: _assetId, photo_public_id: _publicId, photo_secure_url: _secureUrl,
    photo_resource_type: _resourceType, photo_delivery_type: _deliveryType,
    photo_format: _format, photo_bytes: _bytes, ...safe
  } = entry;
  return {
    ...safe,
    photo_url: entry.photo_asset_id ? `/api/client/progress/${entry.id}/photo` : null
  };
}

const parseTimestamp = (value) => {
  if (!value) return null;
  if (value instanceof Date) return value;
  if (typeof value.toDate === 'function') return value.toDate();
  if (typeof value._seconds === 'number') return new Date(value._seconds * 1000);
  if (typeof value.seconds === 'number') return new Date(value.seconds * 1000);
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
};

/* ============================================================
   DASHBOARD
   ============================================================ */
router.get('/dashboard', async (request, response) => {
  const userId = Number(request.auth.sub);
  const streakFrom = new Date(Date.now() - 366 * 24 * 60 * 60 * 1000);
  const [
  userSnapshot,
  profileSnapshot,
    subscription,
  progress,
  meals,
  workouts,
  streakWorkouts,
  bookings,
  messages
] = await Promise.all([
  getDocument('users', userId).get(),
  getDocument('client_profiles', userId).get(),
  getCurrentSubscription(userId),
  listDocuments('progress_entries', {
    filters: [['user_id', '==', userId]],
    orderBy: [['recorded_at', 'desc']],
    serverOrderBy: true,
    limit: 30
  }),
  listDocuments('meal_logs', {
    filters: [['user_id', '==', userId]],
    orderBy: [['logged_at', 'desc']],
    serverOrderBy: true,
    limit: 100
  }),
  listDocuments('workout_logs', {
    filters: [['user_id', '==', userId]],
    orderBy: [['completed_at', 'desc']],
    serverOrderBy: true,
    limit: 100
  }),
  listDocuments('workout_logs', {
    filters: [['user_id', '==', userId], ['completed_at', '>=', streakFrom]],
    orderBy: [['completed_at', 'desc']],
    serverOrderBy: true,
    limit: 400
  }),
  listDocuments('bookings', {
    filters: [['user_id', '==', userId]],
    orderBy: [['requested_at', 'desc']],
    serverOrderBy: true,
    limit: 20
  }),
  listDocuments('messages', {
    filters: [['user_id', '==', userId]],
    orderBy: [['created_at', 'desc']],
    serverOrderBy: true,
    limit: 50
  })
]);

const user = userSnapshot.exists ? userSnapshot.data() : {};
const profile = profileSnapshot.exists ? profileSnapshot.data() : {};
  // streak calculation — fixed to use parseTimestamp
  const workoutDays = new Set(
    streakWorkouts
      .map(w => parseTimestamp(w.completed_at))
      .filter(d => d && !Number.isNaN(d.getTime()))
      .map(d => `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`)
  );
  let streak = 0;
  const cursor = new Date();
  cursor.setHours(0, 0, 0, 0);
  for (let i = 0; i < 365; i++) {
    const key = `${cursor.getFullYear()}-${cursor.getMonth() + 1}-${cursor.getDate()}`;
    if (workoutDays.has(key)) {
      streak++;
      cursor.setDate(cursor.getDate() - 1);
    } else if (i === 0) {
      cursor.setDate(cursor.getDate() - 1);
    } else {
      break;
    }
  }

  response.json({
    profile: {
      name: profile.name || user.name || null,
      phone: profile.phone || null,
      goal: profile.goal || null,
      height_cm: profile.height_cm ?? null,
      avatar_url: profile.avatar_asset_id ? '/api/client/profile/avatar' : null
    },
    subscription: subscription ? normalizeTimestamps(subscription) : null,
    progress: normalizeArray(progress).map(safeProgressEntry),
    meals:    normalizeArray(meals),
    workouts: normalizeArray(workouts),
    bookings: normalizeArray(bookings),
    messages: normalizeArray(messages),
    stats: {
      latestWeightKg: progress[0]?.weight_kg ?? null,
      latestBodyFatPercent: progress[0]?.body_fat_percent ?? null,
      mealCount: meals.length,
      streak
    },
    achievements: { items: [] }
  });
});

router.get('/payments', async (request, response) => {
  const userId = Number(request.auth.sub);
  const userSnapshot = await getDocument('users', userId).get();
  if (!userSnapshot.exists) return response.status(404).json({ error: 'Account not found' });
  const email = String(userSnapshot.get('email') || '').toLowerCase();
  const [payments, subscriptions, orders] = await Promise.all([
    listDocuments('subscription_payments', {
      filters: [['user_id', '==', userId]],
      orderBy: [['created_at', 'desc']],
      serverOrderBy: true,
      limit: 100
    }),
    listDocuments('subscriptions', {
      filters: [['user_id', '==', userId]],
      orderBy: [['created_at', 'desc']],
      serverOrderBy: true,
      limit: 100
    }),
    email ? listDocuments('shop_orders', {
      filters: [['customer_email', '==', email]],
      orderBy: [['created_at', 'desc']],
      serverOrderBy: true,
      limit: 100
    }) : Promise.resolve([])
  ]);
  const history = [
    ...payments.map((payment) => ({
      ...payment,
      kind: 'subscription',
      tx_ref: payment.tx_ref
    })),
    ...orders.map((order) => ({
      ...order,
      kind: 'shop',
      status: order.status === 'successful' ? 'successful' : order.status || 'pending'
    })),
    ...subscriptions
      .filter((subscription) => subscription.payment_reference &&
        !payments.some((payment) => String(payment.id) === String(subscription.payment_reference)))
      .map((subscription) => ({
        ...subscription,
        kind: 'subscription',
        status: 'successful',
        tx_ref: subscription.payment_reference,
        created_at: subscription.started_at || subscription.created_at
      }))
  ].sort((a, b) => (parseTimestamp(b.created_at)?.getTime() || 0) - (parseTimestamp(a.created_at)?.getTime() || 0));
  response.setHeader('Cache-Control', 'no-store');
  response.json({ payments: normalizeArray(history) });
});

registerNotificationRoutes(router, 'client');

router.get('/consent', async (request, response) => {
  const userId = Number(request.auth.sub);
  const records = await listDocuments('consent_records', {
    filters: [['user_id', '==', userId]],
    limit: 200
  });
  const emailRecords = records
    .filter((record) => record.channel === 'email')
    .sort((a, b) => (parseTimestamp(b.created_at)?.getTime() || 0) -
      (parseTimestamp(a.created_at)?.getTime() || 0));
  response.setHeader('Cache-Control', 'no-store');
  response.json({
    email_marketing: emailRecords[0]?.status === 'opt_in'
  });
});

router.post('/consent', async (request, response) => {
  const optedIn = request.body?.email_marketing;
  if (typeof optedIn !== 'boolean') {
    return response.status(400).json({ error: 'Email marketing preference must be true or false.' });
  }
  const userId = Number(request.auth.sub);
  const id = await allocateId('consent_records');
  const now = new Date();
  const record = {
    id,
    user_id: userId,
    channel: 'email',
    status: optedIn ? 'opt_in' : 'opt_out',
    source: 'client_settings',
    note: 'Member updated email marketing preference',
    recorded_by: userId,
    created_at: now,
    opted_in_at: optedIn ? now : null,
    opted_out_at: optedIn ? null : now
  };
  await getCollection('consent_records').doc(String(id)).create(record);
  response.status(201).json({ email_marketing: optedIn });
});

/* ============================================================
   PROFILE
   ============================================================ */
router.patch('/profile', async (request, response) => {
  const userId = Number(request.auth.sub);
  const profileRef = getDocument('client_profiles', userId);
  const currentSnapshot = await profileRef.get();
  const current = currentSnapshot.exists ? currentSnapshot.data() : { phone: null, goal: null, height_cm: null };

  const body = request.body || {};
  if ((Object.hasOwn(body, 'name') && typeof body.name !== 'string') ||
      (Object.hasOwn(body, 'phone') && body.phone !== null && typeof body.phone !== 'string') ||
      (Object.hasOwn(body, 'goal') && body.goal !== null && typeof body.goal !== 'string') ||
      (Object.hasOwn(body, 'height_cm') && body.height_cm !== null &&
        typeof body.height_cm !== 'string' && typeof body.height_cm !== 'number')) {
    return response.status(400).json({ error: 'Profile values are invalid' });
  }

  const name = Object.hasOwn(body, 'name') ? body.name.trim() : undefined;
  const phone = Object.hasOwn(body, 'phone')
    ? (body.phone === null ? null : String(body.phone).trim())
    : current.phone;
  const goal = Object.hasOwn(body, 'goal')
    ? (body.goal === null ? null : String(body.goal).trim())
    : current.goal;
  const heightInput = body.height_cm;
  const height = Object.hasOwn(body, 'height_cm')
    ? (heightInput === null || heightInput === '' ? null : Number(heightInput))
    : current.height_cm;

  if ((name !== undefined && (name.length < 2 || name.length > 100)) ||
      (phone && phone.length > 32) || (goal && goal.length > 500) ||
      (height !== null && (!Number.isFinite(height) || height < 50 || height > 300))) {
    return response.status(400).json({ error: 'Profile values are invalid' });
  }

  const db = profileRef.firestore;

const updatedName = name !== undefined
  ? name.replace(/\s+/g, ' ')
  : current.name || null;

await db.runTransaction(async (transaction) => {
  const profileUpdates = {
    user_id: userId,
    phone: phone || null,
    goal: goal || null,
    height_cm: height,
    updated_at: new Date()
  };

  if (name !== undefined) {
    profileUpdates.name = updatedName;

    transaction.set(
      getDocument('users', userId),
      {
        name: updatedName,
        updated_at: new Date()
      },
      { merge: true }
    );
  }

  transaction.set(profileRef, profileUpdates, { merge: true });
});

return response.json({
  profile: {
    name: updatedName,
    phone: phone || null,
    goal: goal || null,
    height_cm: height
  }
});
});

router.post('/profile/avatar', avatarUpload, async (request, response) => {
  if (!request.file) return response.status(400).json({ error: 'Choose a profile image to upload' });
  const userId = Number(request.auth.sub);
  const profileRef = getDocument('client_profiles', userId);
  const currentSnapshot = await profileRef.get();
  const current = currentSnapshot.exists ? currentSnapshot.data() : {};
  const asset = await trackUpload(request.file, {
    scope: 'profile-avatar', ownerUserId: userId, uploadedBy: userId
  });
  const fields = {
    avatar_asset_id: asset.id,
    avatar_public_id: asset.public_id,
    avatar_secure_url: asset.secure_url,
    avatar_resource_type: asset.resource_type,
    avatar_delivery_type: asset.delivery_type,
    avatar_format: asset.format,
    avatar_bytes: asset.bytes,
    updated_at: new Date()
  };
  try {
    await profileRef.set({ user_id: userId, ...fields }, { merge: true });
  } catch (error) {
    await cleanupUpload(asset.id).catch((cleanupError) => console.error('[uploads] Profile image rollback pending:', cleanupError.code));
    throw error;
  }
  await attachUpload(asset.id, {
    ownerUserId: userId, uploadedBy: userId, scope: 'profile-avatar',
    collection: 'client_profiles', recordId: userId
  }).catch((error) => console.error('[uploads] Profile image link tracking pending:', error.code));
  if (current.avatar_asset_id && Number(current.avatar_asset_id) !== Number(asset.id)) {
    await cleanupUpload(current.avatar_asset_id).catch((error) => console.error('[uploads] Replaced profile image cleanup pending:', error.code));
  }
  response.status(201).json({
    avatar_url: '/api/client/profile/avatar',
    upload: publicUploadFields(asset)
  });
});

router.get('/profile/avatar', async (request, response) => {
  const profile = await getDocument('client_profiles', Number(request.auth.sub)).get();
  if (!profile.exists || !profile.get('avatar_asset_id')) return response.status(404).end();
  const asset = await getDocument('uploaded_assets', profile.get('avatar_asset_id')).get();
  if (!asset.exists) return response.status(404).end();
  response.setHeader('Cache-Control', 'private, no-store');
  response.redirect(302, privateDownloadUrl(asset.data()));
});

router.delete('/profile/avatar', async (request, response) => {
  const profileRef = getDocument('client_profiles', Number(request.auth.sub));
  const profile = await profileRef.get();
  const assetId = profile.exists ? profile.get('avatar_asset_id') : null;
  if (!assetId) return response.status(204).end();
  await profileRef.set({
    avatar_asset_id: null, avatar_public_id: null, avatar_secure_url: null,
    avatar_resource_type: null, avatar_delivery_type: null, avatar_format: null,
    avatar_bytes: null, updated_at: new Date()
  }, { merge: true });
  try {
    await cleanupUpload(assetId);
    response.status(204).end();
  } catch (error) {
    console.error('[uploads] Removed profile photo cleanup pending:', error.code);
    response.status(202).json({ deleted: true, cleanup_pending: true });
  }
});

/* ============================================================
   MEALS
   ============================================================ */
router.get('/meals', async (request, response) => {
  const meals = await listDocuments('meal_logs', {
    filters: [['user_id', '==', Number(request.auth.sub)]],
    orderBy: [['logged_at', 'desc']],
    serverOrderBy: true,
    limit: 50
  });
  response.json({ meals: normalizeArray(meals) });
});

router.post('/meals', async (request, response) => {
  const body = request.body || {};
  const mealName = typeof body.meal_name === 'string' ? body.meal_name.trim() : '';
  const validNumberInput = (v) => typeof v === 'number' || typeof v === 'string';
  if ((body.calories !== undefined && body.calories !== null && body.calories !== '' && !validNumberInput(body.calories)) ||
      (body.protein_g !== undefined && body.protein_g !== null && body.protein_g !== '' && !validNumberInput(body.protein_g))) {
    return response.status(400).json({ error: 'Meal name and nutrition values are invalid' });
  }
  const calories = body.calories === undefined || body.calories === null || body.calories === '' ? null : Number(body.calories);
  const protein  = body.protein_g === undefined || body.protein_g === null || body.protein_g === '' ? null : Number(body.protein_g);
  if (!mealName || mealName.length > 120 ||
      (calories !== null && (!Number.isInteger(calories) || calories < 0 || calories > 10000)) ||
      (protein !== null && (!Number.isFinite(protein) || protein < 0 || protein > 1000))) {
    return response.status(400).json({ error: 'Meal name and nutrition values are invalid' });
  }
  const meal = {
    id: await allocateId('meal_logs'),
    user_id: Number(request.auth.sub),
    meal_name: mealName, calories, protein_g: protein,
    logged_at: new Date()
  };
  await getCollection('meal_logs').doc(String(meal.id)).create(meal);
  return response.status(201).json(normalizeTimestamps(meal));
});

router.patch('/meals/:id', async (request, response) => {
  const ref = getDocument('meal_logs', request.params.id);
  const snap = await ref.get();
  if (!snap.exists) return response.status(404).json({ error: 'Meal not found' });
  if (Number(snap.get('user_id')) !== Number(request.auth.sub)) {
    return response.status(403).json({ error: 'Not your meal' });
  }
  const body = request.body || {};
  const updates = {};
  if (Object.hasOwn(body, 'meal_name')) {
    const name = String(body.meal_name || '').trim();
    if (!name || name.length > 120) return response.status(400).json({ error: 'Invalid meal name' });
    updates.meal_name = name;
  }
  if (Object.hasOwn(body, 'calories')) {
    const c = Number(body.calories);
    if (!Number.isInteger(c) || c < 0 || c > 10000) return response.status(400).json({ error: 'Invalid calories' });
    updates.calories = c;
  }
  if (Object.hasOwn(body, 'protein_g')) {
    const p = Number(body.protein_g);
    if (!Number.isFinite(p) || p < 0 || p > 1000) return response.status(400).json({ error: 'Invalid protein' });
    updates.protein_g = p;
  }
  if (!Object.keys(updates).length) return response.status(400).json({ error: 'No fields to update' });
  updates.updated_at = new Date();
  await ref.set(updates, { merge: true });
  const fresh = await ref.get();
  return response.json({ meal: normalizeTimestamps({ id: ref.id, ...fresh.data() }) });
});

router.delete('/meals/:id', async (request, response) => {
  const ref = getDocument('meal_logs', request.params.id);
  const snap = await ref.get();
  if (!snap.exists) return response.status(404).json({ error: 'Meal not found' });
  if (Number(snap.get('user_id')) !== Number(request.auth.sub)) {
    return response.status(403).json({ error: 'Not your meal' });
  }
  await ref.delete();
  return response.status(204).end();
});

/* ============================================================
   WORKOUTS
   ============================================================ */
router.get('/workouts', async (request, response) => {
  const workouts = await listDocuments('workout_logs', {
    filters: [['user_id', '==', Number(request.auth.sub)]],
    orderBy: [['completed_at', 'desc']],
    serverOrderBy: true,
    limit: 50
  });
  response.json({ workouts: normalizeArray(workouts) });
});

router.post('/workouts', async (request, response) => {
  const parsed = validateWorkoutInput(request.body);
  if (parsed.error) return response.status(400).json({ error: parsed.error });
  const userId = Number(request.auth.sub);
  const idempotencyKey = request.body?.idempotency_key;
  if (!isIdempotencyKey(idempotencyKey)) {
    return response.status(400).json({ error: 'A valid workout request key is required.' });
  }
  const ref = getDocument('workout_logs', `client-${userId}-${idempotencyKey}`);
  const workout = {
    id: ref.id,
    user_id: userId,
    ...parsed.value,
    completed_at: new Date()
  };
  const result = await createMemberRecordIdempotently(getFirestore(), ref, workout, userId);
  if (result.error) return response.status(409).json({ error: result.error });
  return response.status(result.created ? 201 : 200).json(normalizeTimestamps(result.record));
});

router.patch('/workouts/:id', async (request, response) => {
  const ref = getDocument('workout_logs', request.params.id);
  const snap = await ref.get();
  if (!snap.exists) return response.status(404).json({ error: 'Workout not found' });
  if (Number(snap.get('user_id')) !== Number(request.auth.sub)) {
    return response.status(403).json({ error: 'Not your workout' });
  }
  const body = request.body || {};
  const updates = {};
  if (Object.hasOwn(body, 'workout_name')) {
    const name = String(body.workout_name || '').trim();
    if (!name || name.length > 120) return response.status(400).json({ error: 'Invalid workout name' });
    updates.workout_name = name;
  }
  if (Object.hasOwn(body, 'duration_minutes')) {
    const d = Number(body.duration_minutes);
    if (!Number.isInteger(d) || d < 1 || d > 1440) return response.status(400).json({ error: 'Invalid duration' });
    updates.duration_minutes = d;
  }
  if (!Object.keys(updates).length) return response.status(400).json({ error: 'No fields to update' });
  updates.updated_at = new Date();
  await ref.set(updates, { merge: true });
  const fresh = await ref.get();
  return response.json({ workout: normalizeTimestamps({ id: ref.id, ...fresh.data() }) });
});

router.delete('/workouts/:id', async (request, response) => {
  const ref = getDocument('workout_logs', request.params.id);
  const snap = await ref.get();
  if (!snap.exists) return response.status(404).json({ error: 'Workout not found' });
  if (Number(snap.get('user_id')) !== Number(request.auth.sub)) {
    return response.status(403).json({ error: 'Not your workout' });
  }
  await ref.delete();
  return response.status(204).end();
});

/* ============================================================
   PROGRESS
   ============================================================ */
router.get('/progress', async (request, response) => {
  const progress = await listDocuments('progress_entries', {
    filters: [['user_id', '==', Number(request.auth.sub)]],
    orderBy: [['recorded_at', 'desc']],
    serverOrderBy: true,
    limit: 60
  });
  response.json({ progress: normalizeArray(progress).map(safeProgressEntry) });
});

router.get('/progress/:id/photo', async (request, response) => {
  if (!/^\d+$/.test(request.params.id)) return response.status(404).end();
  const entry = await getDocument('progress_entries', request.params.id).get();
  if (!entry.exists || Number(entry.get('user_id')) !== Number(request.auth.sub) || !entry.get('photo_asset_id')) {
    return response.status(404).end();
  }
  const asset = await getDocument('uploaded_assets', entry.get('photo_asset_id')).get();
  if (!asset.exists) return response.status(404).end();
  response.setHeader('Cache-Control', 'private, no-store');
  response.redirect(302, privateDownloadUrl(asset.data()));
});

router.post('/progress/:id/photo', progressPhotoUpload, async (request, response) => {
  if (!/^\d+$/.test(request.params.id) || !request.file) {
    return response.status(400).json({ error: 'Choose a progress photo to upload' });
  }
  const userId = Number(request.auth.sub);
  const ref = getDocument('progress_entries', request.params.id);
  const entry = await ref.get();
  if (!entry.exists || Number(entry.get('user_id')) !== userId) return response.status(404).json({ error: 'Progress entry not found' });
  const asset = await trackUpload(request.file, {
    scope: 'progress-photo', ownerUserId: userId, uploadedBy: userId
  });
  const previousAssetId = entry.get('photo_asset_id');
  try {
    await ref.set({
      photo_asset_id: asset.id, photo_public_id: asset.public_id,
      photo_secure_url: asset.secure_url, photo_resource_type: asset.resource_type,
      photo_delivery_type: asset.delivery_type, photo_format: asset.format,
      photo_bytes: asset.bytes, updated_at: new Date()
    }, { merge: true });
  } catch (error) {
    await cleanupUpload(asset.id).catch((cleanupError) => console.error('[uploads] Progress photo rollback pending:', cleanupError.code));
    throw error;
  }
  await attachUpload(asset.id, {
    ownerUserId: userId, uploadedBy: userId, scope: 'progress-photo',
    collection: 'progress_entries', recordId: request.params.id
  }).catch((error) => console.error('[uploads] Progress photo link tracking pending:', error.code));
  if (previousAssetId) await cleanupUpload(previousAssetId).catch((error) => console.error('[uploads] Replaced progress photo cleanup pending:', error.code));
  response.status(201).json({ photo_url: `/api/client/progress/${request.params.id}/photo`, upload: publicUploadFields(asset) });
});

router.delete('/progress/:id/photo', async (request, response) => {
  if (!/^\d+$/.test(request.params.id)) return response.status(404).end();
  const ref = getDocument('progress_entries', request.params.id);
  const entry = await ref.get();
  if (!entry.exists || Number(entry.get('user_id')) !== Number(request.auth.sub)) {
    return response.status(404).json({ error: 'Progress entry not found' });
  }
  const assetId = entry.get('photo_asset_id');
  if (!assetId) return response.status(204).end();
  await ref.set({
    photo_asset_id: null, photo_public_id: null, photo_secure_url: null,
    photo_resource_type: null, photo_delivery_type: null, photo_format: null,
    photo_bytes: null, updated_at: new Date()
  }, { merge: true });
  try {
    await cleanupUpload(assetId);
    response.status(204).end();
  } catch (error) {
    console.error('[uploads] Removed progress photo cleanup pending:', error.code);
    response.status(202).json({ deleted: true, cleanup_pending: true });
  }
});

router.post('/progress', progressPhotoUpload, async (request, response) => {
  const parsed = validateProgressInput(request.body);
  if (parsed.error) return response.status(400).json({ error: parsed.error });
  let photoAsset = null;
  if (request.file) {
    photoAsset = await trackUpload(request.file, {
      scope: 'progress-photo',
      ownerUserId: Number(request.auth.sub),
      uploadedBy: Number(request.auth.sub)
    });
  }
  const progress = {
    id: await allocateId('progress_entries'),
    user_id: Number(request.auth.sub),
    ...parsed.value,
    photo_asset_id: photoAsset?.id || null,
    photo_public_id: photoAsset?.public_id || null,
    photo_secure_url: photoAsset?.secure_url || null,
    photo_resource_type: photoAsset?.resource_type || null,
    photo_delivery_type: photoAsset?.delivery_type || null,
    photo_format: photoAsset?.format || null,
    photo_bytes: photoAsset?.bytes || null,
    recorded_at: new Date()
  };
  try {
    await getCollection('progress_entries').doc(String(progress.id)).create(progress);
  } catch (error) {
    if (photoAsset) await cleanupUpload(photoAsset.id).catch((cleanupError) => console.error('[uploads] Progress photo rollback pending:', cleanupError.code));
    throw error;
  }
  if (photoAsset) await attachUpload(photoAsset.id, {
    ownerUserId: Number(request.auth.sub), uploadedBy: Number(request.auth.sub),
    scope: 'progress-photo', collection: 'progress_entries', recordId: progress.id
  }).catch((error) => console.error('[uploads] Progress photo link tracking pending:', error.code));
  await notifyAdminsSafely({
    eventKey: `progress:${progress.id}:created`,
    type: 'progress',
    category: 'operations',
    title: 'Member progress updated',
    message: 'A member recorded a new progress entry.',
    navigateTo: 'clients'
  });
  return response.status(201).json(safeProgressEntry(normalizeTimestamps(progress)));
});

/* ============================================================
   BOOKINGS
   ============================================================ */
router.get('/bookings', async (request, response) => {
  const bookings = await listDocuments('bookings', {
    filters: [['user_id', '==', Number(request.auth.sub)]],
    orderBy: [['requested_at', 'desc']],
    serverOrderBy: true,
    limit: 50
  });
  response.json({ bookings: normalizeArray(bookings) });
});

router.get('/bookings/:id', async (request, response) => {
  const ref = getDocument('bookings', request.params.id);
  const snap = await ref.get();
  if (!snap.exists) return response.status(404).json({ error: 'Booking not found' });
  if (Number(snap.get('user_id')) !== Number(request.auth.sub)) {
    return response.status(403).json({ error: 'Not your booking' });
  }
  response.json({ booking: normalizeTimestamps({ id: snap.id, ...snap.data() }) });
});

router.post('/bookings', async (request, response) => {
  const body = request.body || {};
  const service = typeof body.service === 'string' ? body.service.trim() : '';
  const requestedAtInput = body.requested_at;
  const requestedAt = typeof requestedAtInput === 'string' &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})?$/.test(requestedAtInput)
    ? new Date(requestedAtInput) : null;
  const notes = typeof body.notes === 'string' ? body.notes.trim().slice(0, 500) : null;
  if (!service || service.length > 120 || !requestedAt || Number.isNaN(requestedAt.getTime()) ||
      requestedAt.getTime() < Date.now() - 60_000) {
    return response.status(400).json({ error: 'Choose a valid service and a future booking time' });
  }
  const booking = {
    id: await allocateId('bookings'),
    user_id: Number(request.auth.sub),
    service, requested_at: requestedAt, status: 'pending',
    notes: notes || null, created_at: new Date()
  };
  await getCollection('bookings').doc(String(booking.id)).create(booking);
  await notifyAdminsSafely({
    eventKey: `booking:${booking.id}:created`,
    type: 'booking',
    category: 'bookings',
    title: 'New booking request',
    message: 'A member submitted a booking request.',
    navigateTo: 'bookings'
  });
  return response.status(201).json(normalizeTimestamps(booking));
});

router.patch('/bookings/:id', async (request, response) => {
  const ref = getDocument('bookings', request.params.id);
  const snap = await ref.get();
  if (!snap.exists) return response.status(404).json({ error: 'Booking not found' });
  if (Number(snap.get('user_id')) !== Number(request.auth.sub)) {
    return response.status(403).json({ error: 'Not your booking' });
  }

  const current = snap.data();
  if (current.status !== 'pending') {
    return response.status(409).json({
      error: `This booking is ${current.status} and can no longer be edited.`
    });
  }

  const body = request.body || {};
  const updates = {};

  if (Object.hasOwn(body, 'service')) {
    const service = typeof body.service === 'string' ? body.service.trim() : '';
    if (!service || service.length > 120) return response.status(400).json({ error: 'Enter a valid service name' });
    updates.service = service;
  }
  if (Object.hasOwn(body, 'requested_at')) {
    const input = body.requested_at;
    const when = typeof input === 'string' &&
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})?$/.test(input)
      ? new Date(input) : null;
    if (!when || Number.isNaN(when.getTime()) || when.getTime() < Date.now() - 60_000) {
      return response.status(400).json({ error: 'Choose a valid future booking time' });
    }
    updates.requested_at = when;
  }
  if (Object.hasOwn(body, 'notes')) {
    updates.notes = body.notes === null ? null : String(body.notes).trim().slice(0, 500) || null;
  }
  if (!Object.keys(updates).length) return response.status(400).json({ error: 'No editable fields provided' });

  updates.updated_at = new Date();
  await ref.set(updates, { merge: true });
  const fresh = await ref.get();
  const updatedBooking = fresh.data();
  const changed = Object.keys(updates).some((key) =>
    key !== 'updated_at' && String(updates[key]) !== String(current[key])
  );
  if (changed) {
    await notifyAdminsSafely({
      eventKey: `booking:${request.params.id}:member-change:${updatedBooking.service || ''}:${parseTimestamp(updatedBooking.requested_at)?.toISOString() || ''}`,
      type: 'booking',
      category: 'bookings',
      title: 'Booking request updated',
      message: 'A member changed a pending booking request.',
      navigateTo: 'bookings'
    });
  }
  return response.json({ booking: normalizeTimestamps({ id: ref.id, ...fresh.data() }) });
});

router.delete('/bookings/:id', async (request, response) => {
  const ref = getDocument('bookings', request.params.id);
  const snap = await ref.get();
  if (!snap.exists) return response.status(404).json({ error: 'Booking not found' });
  if (Number(snap.get('user_id')) !== Number(request.auth.sub)) {
    return response.status(403).json({ error: 'Not your booking' });
  }
  const status = snap.get('status');
  if (status === 'pending') {
    await ref.delete();
    await notifyAdminsSafely({
      eventKey: `booking:${request.params.id}:cancelled`,
      type: 'booking',
      category: 'bookings',
      title: 'Booking cancelled',
      message: 'A member cancelled a pending booking request.',
      navigateTo: 'bookings'
    });
    return response.status(204).end();
  }
  if (status === 'approved') {
    await ref.set({ status: 'cancelled', cancelled_at: new Date(), updated_at: new Date() }, { merge: true });
    await notifyAdminsSafely({
      eventKey: `booking:${request.params.id}:cancelled`,
      type: 'booking',
      category: 'bookings',
      title: 'Booking cancelled',
      message: 'A member cancelled an approved booking.',
      navigateTo: 'bookings'
    });
    return response.status(204).end();
  }
  await ref.delete();
  return response.status(204).end();
});

/* ============================================================
   MESSAGES — list
   ═══════════════════════════════════════════════════════
   Order matters: the literal routes (/attachments, /typing)
   must come BEFORE the parameterized ones (:messageId/reactions).
   Express matches in definition order.
   ============================================================ */
router.get('/messages', async (request, response) => {
  const userId = Number(request.auth.sub);
  const messages = await listDocuments('messages', {
    filters: [['user_id', '==', userId]],
    orderBy: [['created_at', 'asc']],
    serverOrderBy: true,
    limit: 200
  });

  router.delete('/messages', async (request, response) => {
    const result = await clearChatForUser(Number(request.auth.sub));
    response.json({ cleared: true, count: result.messages, attachments: result.attachments });
  });
  const messageIds = messages.map(m => Number(m.id));

  const [attachments, reactions] = await Promise.all([
    listDocuments('message_attachments', { limit: 5000 }),
    listDocuments('message_reactions', { limit: 5000 })
  ]);

  const attachmentsByMsg = {};
  attachments.forEach(a => {
    if (!messageIds.includes(Number(a.message_id))) return;
    (attachmentsByMsg[a.message_id] ||= []).push({
      ...normalizeTimestamps(a),
      url: `/api/client/messages/attachments/${encodeURIComponent(a.id)}`
    });
  });
  const reactionsByMsg = {};
  reactions.forEach(r => {
    if (!messageIds.includes(Number(r.message_id))) return;
    (reactionsByMsg[r.message_id] ||= []).push(r);
  });

  response.json({
    messages: normalizeArray(messages).map(m => ({
      ...m,
      attachments: attachmentsByMsg[m.id] || [],
      reactions: reactionsByMsg[m.id] || []
    }))
  });
});

router.post('/messages/read', async (request, response) => {
  const userId = Number(request.auth.sub);
  const messages = await listDocuments('messages', {
    filters: [['user_id', '==', userId]],
    limit: 200
  });
  const now = new Date();
  await Promise.all(messages
    .filter((message) => Number(message.sender_id) !== userId && !message.read_at)
    .map((message) => getDocument('messages', message.id).set({ read_at: now }, { merge: true })));
  response.status(204).end();
});

/* Client polls coach typing — MUST be before :messageId routes */
router.get('/messages/typing', async (request, response) => {
  const userId = Number(request.auth.sub);
  response.json({ typing: isTyping(userId) });
});

/* Client signals typing */
router.post('/messages/typing', async (request, response) => {
  const userId = Number(request.auth.sub);
  markTyping(userId, userId);
  response.json({ ok: true });
});

/* Upload attachment — MUST be before :messageId routes */
router.post('/messages/attachments', chatUpload, async (request, response) => {
  if (!request.file) return response.status(400).json({ error: 'No file uploaded' });
  const userId = Number(request.auth.sub);
  const attachmentId = await allocateId('message_attachments');
  const asset = await trackUpload(request.file, {
    scope: 'chat-attachment', ownerUserId: userId, uploadedBy: userId
  });
  const attachment = {
    id: attachmentId, message_id: null, user_id: userId, sender_id: userId,
    original_name: asset.original_name, stored_name: null,
    mime_type: asset.mime_type, size_bytes: asset.bytes,
    upload_asset_id: asset.id, public_id: asset.public_id,
    cloudinary_asset_id: asset.cloudinary_asset_id,
    secure_url: asset.secure_url, resource_type: asset.resource_type,
    delivery_type: asset.delivery_type, format: asset.format,
    width: asset.width, height: asset.height, duration: asset.duration,
    url: `/api/client/messages/attachments/${attachmentId}`,
    created_at: new Date()
  };
  try {
    await getCollection('message_attachments').doc(String(attachmentId)).create(attachment);
  } catch (error) {
    await cleanupUpload(asset.id).catch((cleanupError) => console.error('[uploads] Chat attachment rollback pending:', cleanupError.code));
    throw error;
  }
  await attachUpload(asset.id, {
    ownerUserId: userId, uploadedBy: userId, scope: 'chat-attachment',
    collection: 'message_attachments', recordId: attachmentId
  }).catch((error) => console.error('[uploads] Chat attachment link tracking pending:', error.code));
  response.status(201).json({ attachment: normalizeTimestamps(attachment) });
});

/* Serve attachment */
router.get('/messages/attachments/:attachmentId', async (request, response) => {
  const userId = Number(request.auth.sub);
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
  if (!attachment || Number(attachment.user_id) !== userId) {
    return response.status(404).json({ error: 'Attachment not found' });
  }
  if (attachment.upload_asset_id) {
    const asset = await getDocument('uploaded_assets', attachment.upload_asset_id).get();
    if (!asset.exists) return response.status(404).end();
    response.setHeader('Cache-Control', 'private, no-store');
    return response.redirect(302, privateDownloadUrl(asset.data()));
  }
  const filePath = path.join(uploadsDir, path.basename(attachment.stored_name || ''));
  try {
    await fs.access(filePath);
    response.sendFile(filePath);
  } catch {
    response.status(404).json({ error: 'Attachment not found' });
  }
});

router.delete('/messages/attachments/:attachmentId', async (request, response) => {
  if (!/^\d+$/.test(request.params.attachmentId)) return response.status(400).json({ error: 'Attachment id is invalid' });
  const ref = getDocument('message_attachments', request.params.attachmentId);
  const snapshot = await ref.get();
  if (!snapshot.exists || Number(snapshot.get('user_id')) !== Number(request.auth.sub) ||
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

/* Toggle reaction on a message — verify ownership */
router.post('/messages/:messageId/reactions', async (request, response) => {
  const messageId = Number(request.params.messageId);
  const emoji = String(request.body?.emoji || '').trim();
  if (!messageId || !emoji || emoji.length > 8) {
    return response.status(400).json({ error: 'Invalid message or emoji' });
  }
  const userId = Number(request.auth.sub);

  // Verify the message belongs to this client's thread
  const msgSnap = await getDocument('messages', messageId).get();
  if (!msgSnap.exists || Number(msgSnap.get('user_id')) !== userId) {
    return response.status(403).json({ error: 'Not your message thread' });
  }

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
  response.json({ added: true, reaction: { id, message_id: messageId, user_id: userId, emoji } });
});

/* Send message — must come LAST among /messages routes */
router.post('/messages', async (request, response) => {
  const body = request.body || {};
  const text = typeof body.body === 'string' ? body.body.trim() : '';
  const replyTo = body.reply_to != null ? Number(body.reply_to) : null;
  const attachmentId = body.attachment_id != null ? Number(body.attachment_id) : null;
  if ((!text || text.length > 4000) && !attachmentId) {
    return response.status(400).json({ error: 'Message must be 1–4000 chars, or include an attachment' });
  }
  const userId = Number(request.auth.sub);
  let attachmentRef = null;
  if (attachmentId) {
    attachmentRef = getDocument('message_attachments', attachmentId);
    const attachment = await attachmentRef.get();
    if (!attachment.exists || Number(attachment.get('user_id')) !== userId ||
        Number(attachment.get('sender_id')) !== userId ||
        attachment.get('message_id')) {
      return response.status(404).json({ error: 'Attachment not found' });
    }
  }
  const messageId = await allocateId('messages');
  const message = {
    id: messageId, user_id: userId, sender_id: userId,
    body: text || '', reply_to: replyTo || null, created_at: new Date()
  };
  await getCollection('messages').doc(String(messageId)).create(message);
  if (attachmentRef) await attachmentRef.set({ message_id: messageId, updated_at: new Date() }, { merge: true });
  await notifyAdminsSafely({
    eventKey: `message:${messageId}:created`,
    type: 'message',
    category: 'messages',
    title: 'New member message',
    message: 'A member sent a message to the coaching team.',
    navigateTo: 'messages'
  });
  response.status(201).json({ message: normalizeTimestamps(message) });
});

/* ============================================================
   ASSIGNED PLANS
   ============================================================ */
router.get('/plans', async (request, response) => {
  const userId = Number(request.auth.sub);
  const userSnap = await getDocument('users', userId).get();
  if (!userSnap.exists) return response.status(401).json({ error: 'Account not found' });
  const assignments = await listDocuments('plan_assignments', {
    filters: [['user_id', '==', userId]],
    limit: 100
  });
  const activeAssignment = (planType) => assignments
    .filter((assignment) => assignment.is_active === true && assignment.plan_type === planType)
    .sort((a, b) => (parseTimestamp(b.assigned_at)?.getTime() || 0) -
      (parseTimestamp(a.assigned_at)?.getTime() || 0))[0];
  const resolvePlan = async (planType, legacyCollection) => {
    const assignment = activeAssignment(planType);
    const planId = assignment?.plan_id ||
      userSnap.get(planType === 'meal' ? 'meal_plan_id' : 'workout_plan_id');
    if (!planId) return null;

    const catalogPlan = await getDocument('plans', planId).get();
    if (catalogPlan.exists && catalogPlan.get('type') === planType) {
      return adaptPlanForMember(
        normalizeTimestamps({ id: catalogPlan.id, ...catalogPlan.data() }),
        planType
      );
    }

    const legacyPlan = await getDocument(legacyCollection, planId).get();
    return legacyPlan.exists
      ? normalizeTimestamps({ id: legacyPlan.id, ...legacyPlan.data() })
      : null;
  };
  const [mealPlan, workoutPlan] = await Promise.all([
    resolvePlan('meal', 'meal_plans'),
    resolvePlan('workout', 'workout_plans')
  ]);
  response.json({
    mealPlan,
    workoutPlan
  });
});

router.get('/goals', async (request, response) => {
  const goals = await listDocuments('fitness_goals', {
    filters: [['user_id', '==', Number(request.auth.sub)]],
    orderBy: [['created_at', 'desc']],
    serverOrderBy: true,
    limit: 100
  });
  response.setHeader('Cache-Control', 'no-store');
  response.json({ goals: normalizeArray(goals) });
});

router.post('/goals', async (request, response) => {
  const parsed = validateGoalInput(request.body);
  if (parsed.error) return response.status(400).json({ error: parsed.error });
  const userId = Number(request.auth.sub);
  const idempotencyKey = request.body?.idempotency_key;
  if (!isIdempotencyKey(idempotencyKey)) {
    return response.status(400).json({ error: 'A valid goal request key is required.' });
  }
  const ref = getDocument('fitness_goals', `client-${userId}-${idempotencyKey}`);
  const now = new Date();
  const goal = {
    id: ref.id,
    user_id: userId,
    ...parsed.value,
    created_at: now,
    updated_at: now,
    completed_at: parsed.value.status === 'completed' ? now : null
  };
  const result = await createMemberRecordIdempotently(getFirestore(), ref, goal, userId);
  if (result.error) return response.status(409).json({ error: result.error });
  response.status(result.created ? 201 : 200).json({ goal: normalizeTimestamps(result.record) });
});

router.patch('/goals/:id', async (request, response) => {
  const ref = getDocument('fitness_goals', request.params.id);
  const snapshot = await ref.get();
  if (!snapshot.exists || Number(snapshot.get('user_id')) !== Number(request.auth.sub)) {
    return response.status(404).json({ error: 'Goal not found.' });
  }
  if (!request.body || !Object.keys(request.body).length) {
    return response.status(400).json({ error: 'Provide at least one goal value to update.' });
  }
  const parsed = validateGoalInput(request.body, snapshot.data());
  if (parsed.error) return response.status(400).json({ error: parsed.error });
  const current = snapshot.data();
  const now = new Date();
  const updates = {
    ...parsed.value,
    updated_at: now,
    completed_at: parsed.value.status === 'completed'
      ? current.completed_at || now
      : null
  };
  await ref.set(updates, { merge: true });
  response.json({ goal: normalizeTimestamps({ id: snapshot.id, ...current, ...updates }) });
});

router.delete('/goals/:id', async (request, response) => {
  const ref = getDocument('fitness_goals', request.params.id);
  const snapshot = await ref.get();
  if (!snapshot.exists || Number(snapshot.get('user_id')) !== Number(request.auth.sub)) {
    return response.status(404).json({ error: 'Goal not found.' });
  }
  await ref.delete();
  response.status(204).end();
});

router.get('/weekly-summary', async (request, response) => {
  const userId = Number(request.auth.sub);
  const end = new Date();
  const start = new Date(end.getTime() - 7 * 24 * 60 * 60 * 1000);
  const [workouts, progress, goals, messages] = await Promise.all([
    listDocuments('workout_logs', {
      filters: [['user_id', '==', userId], ['completed_at', '>=', start]],
      orderBy: [['completed_at', 'desc']],
      serverOrderBy: true,
      limit: 500
    }),
    listDocuments('progress_entries', {
      filters: [['user_id', '==', userId], ['recorded_at', '>=', start]],
      orderBy: [['recorded_at', 'desc']],
      serverOrderBy: true,
      limit: 500
    }),
    listDocuments('fitness_goals', { filters: [['user_id', '==', userId]], limit: 500 }),
    listDocuments('messages', {
      filters: [['user_id', '==', userId], ['created_at', '>=', start]],
      orderBy: [['created_at', 'desc']],
      serverOrderBy: true,
      limit: 500
    })
  ]);
  response.setHeader('Cache-Control', 'no-store');
  response.json(summarizeWeeklyActivity({ workouts, progress, goals, messages, userId, start, end }));
});

/* ============================================================
   DAILY CHECK-IN
   ============================================================ */
router.post('/checkins', async (request, response) => {
  const { mood, notes } = request.body || {};
  const entry = {
    id: await allocateId('checkins'),
    user_id: Number(request.auth.sub),
    mood: typeof mood === 'string' ? mood.slice(0, 40) : null,
    notes: typeof notes === 'string' ? notes.slice(0, 1000) : null,
    created_at: new Date()
  };
  await getCollection('checkins').doc(String(entry.id)).create(entry);
  response.status(201).json({ checkin: normalizeTimestamps(entry) });
});

module.exports = router;
