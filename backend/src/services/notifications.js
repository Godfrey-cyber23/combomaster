const crypto = require('node:crypto');
const { FieldPath } = require('firebase-admin/firestore');
const { getCollection, getDocument, getFirestore } = require('../firestore');

const CATEGORY_PREFERENCES = Object.freeze({
  client: ['bookings', 'coaching', 'plans'],
  admin: ['messages', 'bookings', 'members', 'orders', 'operations']
});
const NOTIFICATION_CATEGORIES = Object.freeze([
  'payments', 'bookings', 'coaching', 'plans', 'members', 'messages', 'orders', 'operations', 'security'
]);
const MAX_PAGE_SIZE = 50;
const MAX_MARK_BATCH = 450;

function isValidNotificationId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

function notificationDocumentId(role, userId, eventKey) {
  if (!['client', 'admin'].includes(role) || !Number.isSafeInteger(Number(userId)) ||
      Number(userId) <= 0 || typeof eventKey !== 'string' ||
      !/^[a-zA-Z0-9._:-]{1,240}$/.test(eventKey)) {
    throw new TypeError('Notification recipient and event key are invalid.');
  }
  return crypto.createHash('sha256')
    .update(`${role}:${Number(userId)}:${eventKey}`)
    .digest('hex');
}

function validatePreferenceChanges(role, categories) {
  const allowed = CATEGORY_PREFERENCES[role];
  if (!allowed || !categories || typeof categories !== 'object' ||
      Array.isArray(categories) || Object.getPrototypeOf(categories) !== Object.prototype) {
    return { error: 'Notification preferences are invalid.' };
  }
  const entries = Object.entries(categories);
  if (!entries.length || entries.some(([key, value]) =>
    !allowed.includes(key) || typeof value !== 'boolean'
  )) {
    return { error: 'Choose valid notification categories and boolean values.' };
  }
  return { value: Object.fromEntries(entries) };
}

function defaultPreferences(role) {
  return Object.fromEntries((CATEGORY_PREFERENCES[role] || []).map((category) => [category, true]));
}

function dateToIso(value) {
  if (!value) return null;
  const date = value instanceof Date
    ? value
    : typeof value.toDate === 'function'
      ? value.toDate()
      : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function encodeCursor(snapshot) {
  const createdAt = dateToIso(snapshot.get('created_at'));
  if (!createdAt) return null;
  return Buffer.from(JSON.stringify({ created_at: createdAt, id: snapshot.id })).toString('base64url');
}

function decodeCursor(value) {
  if (!value) return null;
  if (typeof value !== 'string' || value.length > 512) return null;
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
    const date = new Date(parsed.created_at);
    if (!Number.isFinite(date.getTime()) || !isValidNotificationId(parsed.id)) return null;
    return { date, id: parsed.id };
  } catch (_error) {
    return null;
  }
}

async function getPreferences(userId, role) {
  const snapshot = await getDocument('user_notification_preferences', userId).get();
  const defaults = defaultPreferences(role);
  const stored = snapshot.exists && snapshot.get('role') === role
    ? snapshot.get('categories') || {}
    : {};
  Object.keys(defaults).forEach((category) => {
    if (typeof stored[category] === 'boolean') defaults[category] = stored[category];
  });
  return defaults;
}

async function createNotification({
  role,
  userId,
  eventKey,
  type,
  category,
  title,
  message,
  navigateTo,
  essential = false
}) {
  const id = notificationDocumentId(role, userId, eventKey);
  if (!NOTIFICATION_CATEGORIES.includes(category) ||
      typeof title !== 'string' || !title.trim() || title.length > 120 ||
      typeof message !== 'string' || !message.trim() || message.length > 600 ||
      typeof type !== 'string' || type.length > 40 ||
      typeof navigateTo !== 'string' || navigateTo.length > 40) {
    throw new TypeError('Notification content is invalid.');
  }

  if (!essential) {
    const preferences = await getPreferences(Number(userId), role);
    if (preferences[category] === false) return { created: false, skipped: true };
  }

  const ref = getDocument('notifications', id);
  try {
    await ref.create({
      id,
      user_id: Number(userId),
      recipient_role: role,
      event_key: eventKey,
      type,
      category,
      title: title.trim(),
      message: message.trim(),
      navigate_to: navigateTo,
      essential: Boolean(essential),
      is_read: false,
      created_at: new Date(),
      read_at: null
    });
    return { created: true };
  } catch (error) {
    if (error.code === 6 || error.code === 'already-exists') return { created: false, duplicate: true };
    throw error;
  }
}

async function notifyUserSafely(notification) {
  try {
    return await createNotification(notification);
  } catch (error) {
    console.error('[notifications] Could not persist in-app notification.', {
      code: error.code || 'operation_failed',
      type: notification?.type || 'unknown'
    });
    return { created: false, error: true };
  }
}

async function notifyAdminsSafely(notification) {
  try {
    const snapshot = await getCollection('users').where('role', '==', 'admin').get();
    const admins = snapshot.docs
      .map((document) => document.data())
      .filter((admin) => Number.isSafeInteger(Number(admin.id)) && Number(admin.id) > 0);
    const results = await Promise.all(admins.map((admin) => notifyUserSafely({
      ...notification,
      role: 'admin',
      userId: Number(admin.id)
    })));
    return { recipients: admins.length, results };
  } catch (error) {
    console.error('[notifications] Could not resolve administrator recipients.', {
      code: error.code || 'operation_failed',
      type: notification?.type || 'unknown'
    });
    return { recipients: 0, error: true };
  }
}

function serializeNotification(snapshot) {
  const row = snapshot.data();
  return {
    id: snapshot.id,
    type: row.type,
    category: row.category,
    title: row.title,
    message: row.message,
    navigate_to: row.navigate_to,
    is_read: row.is_read === true,
    created_at: dateToIso(row.created_at),
    read_at: dateToIso(row.read_at)
  };
}

function registerNotificationRoutes(router, role, dependencies = {}) {
  const storage = {
    getCollection: dependencies.getCollection || getCollection,
    getDocument: dependencies.getDocument || getDocument,
    getFirestore: dependencies.getFirestore || getFirestore
  };
  const ensureRole = (request, response) => {
    if (request.auth?.role !== role) {
      response.status(403).json({ error: 'Access denied.' });
      return null;
    }
    const userId = Number(request.auth.sub);
    if (!Number.isSafeInteger(userId) || userId <= 0) {
      response.status(401).json({ error: 'Authentication required.' });
      return null;
    }
    return userId;
  };

  const unreadQuery = (userId) => storage.getCollection('notifications')
    .where('user_id', '==', userId)
    .where('recipient_role', '==', role)
    .where('is_read', '==', false);

  router.get('/notifications/unread-count', async (request, response) => {
    const userId = ensureRole(request, response);
    if (!userId) return;
    const countSnapshot = await unreadQuery(userId).count().get();
    response.setHeader('Cache-Control', 'no-store');
    response.json({ unread_count: countSnapshot.data().count });
  });

  router.get('/notifications', async (request, response) => {
    const userId = ensureRole(request, response);
    if (!userId) return;
    const requestedLimit = Number(request.query.limit || 20);
    if (!Number.isInteger(requestedLimit) || requestedLimit < 1 || requestedLimit > MAX_PAGE_SIZE) {
      return response.status(400).json({ error: `limit must be between 1 and ${MAX_PAGE_SIZE}.` });
    }
    const cursorValue = request.query.cursor;
    const cursor = cursorValue === undefined ? null : decodeCursor(cursorValue);
    if (cursorValue !== undefined && !cursor) {
      return response.status(400).json({ error: 'Notification cursor is invalid.' });
    }

    let query = storage.getCollection('notifications')
      .where('user_id', '==', userId)
      .where('recipient_role', '==', role)
      .orderBy('created_at', 'desc')
      .orderBy(FieldPath.documentId(), 'desc');
    if (cursor) query = query.startAfter(cursor.date, cursor.id);
    const [pageSnapshot, countSnapshot] = await Promise.all([
      query.limit(requestedLimit + 1).get(),
      unreadQuery(userId).count().get()
    ]);
    const hasMore = pageSnapshot.docs.length > requestedLimit;
    const page = pageSnapshot.docs.slice(0, requestedLimit);
    response.setHeader('Cache-Control', 'no-store');
    response.json({
      items: page.map(serializeNotification),
      unread_count: countSnapshot.data().count,
      next_cursor: hasMore ? encodeCursor(page[page.length - 1]) : null
    });
  });

  router.get('/notification-preferences', async (request, response) => {
    const userId = ensureRole(request, response);
    if (!userId) return;
    response.setHeader('Cache-Control', 'no-store');
    response.json({ categories: await getPreferences(userId, role) });
  });

  router.put('/notification-preferences', async (request, response) => {
    const userId = ensureRole(request, response);
    if (!userId) return;
    const validated = validatePreferenceChanges(role, request.body?.categories);
    if (validated.error) return response.status(400).json({ error: validated.error });
    const current = await getPreferences(userId, role);
    const categories = { ...current, ...validated.value };
    await getDocument('user_notification_preferences', userId).set({
      user_id: userId,
      role,
      categories,
      updated_at: new Date()
    }, { merge: true });
    response.json({ categories });
  });

  router.patch('/notifications/:notificationId/read', async (request, response) => {
    const userId = ensureRole(request, response);
    if (!userId) return;
    const id = request.params.notificationId;
    if (!isValidNotificationId(id)) return response.status(404).json({ error: 'Notification not found.' });
    const ref = storage.getDocument('notifications', id);
    const snapshot = await ref.get();
    if (!snapshot.exists || Number(snapshot.get('user_id')) !== userId ||
        snapshot.get('recipient_role') !== role) {
      return response.status(404).json({ error: 'Notification not found.' });
    }
    if (snapshot.get('is_read') !== true) {
      await ref.update({ is_read: true, read_at: new Date() });
    }
    const countSnapshot = await unreadQuery(userId).count().get();
    response.json({ read: true, unread_count: countSnapshot.data().count });
  });

  router.post('/notifications/read-all', async (request, response) => {
    const userId = ensureRole(request, response);
    if (!userId) return;
    let updated = 0;
    while (true) {
      const snapshot = await unreadQuery(userId).limit(MAX_MARK_BATCH).get();
      if (snapshot.empty) break;
      const batch = storage.getFirestore().batch();
      snapshot.docs.forEach((document) => {
        batch.update(document.ref, { is_read: true, read_at: new Date() });
      });
      await batch.commit();
      updated += snapshot.docs.length;
      if (snapshot.docs.length < MAX_MARK_BATCH) break;
    }
    response.json({ updated, unread_count: 0 });
  });

  router.delete('/notifications/:notificationId', async (request, response) => {
    const userId = ensureRole(request, response);
    if (!userId) return;
    const id = request.params.notificationId;
    if (!isValidNotificationId(id)) return response.status(404).json({ error: 'Notification not found.' });
    const ref = storage.getDocument('notifications', id);
    const snapshot = await ref.get();
    if (!snapshot.exists || Number(snapshot.get('user_id')) !== userId ||
        snapshot.get('recipient_role') !== role) {
      return response.status(404).json({ error: 'Notification not found.' });
    }
    await ref.delete();
    const countSnapshot = await unreadQuery(userId).count().get();
    response.json({ deleted: true, unread_count: countSnapshot.data().count });
  });
}

module.exports = {
  CATEGORY_PREFERENCES,
  NOTIFICATION_CATEGORIES,
  createNotification,
  defaultPreferences,
  isValidNotificationId,
  notificationDocumentId,
  notifyAdminsSafely,
  notifyUserSafely,
  registerNotificationRoutes,
  validatePreferenceChanges
};
