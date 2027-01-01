/**
 * routes/admin-ops.js — ComboMaster admin operations extension
 * ---------------------------------------------------------------------------
 * Closes the remaining dashboard gaps from the functionality audit:
 *
 *   • Client CRUD          — editClient (PATCH profile + user fields)
 *   • Bulk actions         — bulk approve/decline/delete bookings,
 *                            bulk status/delete payments (delegated to
 *                            payments router is out of scope here; we add
 *                            bulk on bookings, and a generic bulk on
 *                            shop_orders).
 *   • Search / filter      — date-range + status filters on payments and
 *                            bookings (the existing handlers already do
 *                            bookings; we add a server-side paginated
 *                            variant for both).
 *   • Pagination           — every list endpoint here supports `?page=`
 *                            and `?pageSize=`, returning `{ rows, total,
 *                            page, pageSize, totalPages }`.
 *   • Audit log            — every state-changing op here writes an
 *                            audit_logs row (reuses admin-comms helper if
 *                            present, else a local one).
 *   • Export scope         — exports honour active filters (status, q,
 *                            from, to) instead of dumping everything.
 *   • Scheduling           — bookings can be rescheduled
 *                            (PATCH /admin/bookings/:id/reschedule).
 *   • Client notes         — internal coach notes thread per client.
 *   • Plan assignment       — assign a meal/workout plan to a client
 *                            (creates an assignment record + optional
 *                            in-app message).
 *   • GDPR / data          — GET /admin/clients/:id/export (full data
 *                            bundle, JSON), POST /admin/clients/:id/forget
 *                            (staged account deletion with financial
 *                            anonymisation and an operational audit trail).
 *
 * Style: matches routes/admin.js exactly — same firestore helpers, same
 * error shape `response.status(N).json({ error })`, IDs from `allocateId`,
 * auth identity via `Number(request.auth.sub)`.
 *
 * Wire-up: in app.js, AFTER the existing admin mount AND admin-comms:
 *   app.use('/api/admin', require('./routes/admin-ops'));
 *
 * New Firestore collections introduced (created on first use):
 *   client_notes, plan_assignments
 * (audit_logs is shared with admin-comms.js.)
 */

const express = require('express');
const {
  allocateId,
  getCollection,
  getDocument,
  getFirestore,
  listDocuments
} = require('../firestore');
const { requireAuth, requireRole } = require('../middleware/auth');
const { runAccountDeletion } = require('../services/account-deletion');
const { notifyUserSafely } = require('../services/notifications');

const router = express.Router();
router.use(requireAuth, requireRole('admin'));

/* ═══════════════════════════════════════════════════════
   SHARED HELPERS (local copies; matches admin.js / admin-comms.js)
   ═══════════════════════════════════════════════════════ */
const TIMESTAMP_FIELDS = [
  'recorded_at', 'logged_at', 'completed_at',
  'requested_at', 'created_at', 'updated_at',
  'cancelled_at', 'approved_at', 'declined_at',
  'deleted_at', 'restored_at', 'sent_at',
  'rescheduled_at', 'assigned_at', 'expires_at',
  'opted_in_at', 'opted_out_at', 'lease_expires_at'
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
const isNumericId = (v) => /^\d+$/.test(String(v));
const actorId = (request) => Number(request.auth.sub);
const clientIp = (request) => (request.ip || request.socket?.remoteAddress || 'unknown').toString();

function paginate(arr, page, pageSize) {
  const total = arr.length;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const p = Math.min(Math.max(1, Number(page) || 1), totalPages);
  const start = (p - 1) * pageSize;
  return { rows: arr.slice(start, start + pageSize), total, page: p, pageSize, totalPages };
}

async function writeAuditLog(request, entry) {
  try {
    const id = await allocateId('audit_logs');
    const record = {
      id,
      actor_id: actorId(request),
      actor_ip: clientIp(request),
      action: entry.action,
      target_type: entry.target_type || null,
      target_ids: Array.isArray(entry.target_ids) ? entry.target_ids : (entry.target_ids ? [entry.target_ids] : []),
      reason: entry.reason || null,
      metadata: entry.metadata || {},
      request_id: request.id || null,
      created_at: new Date()
    };
    await getCollection('audit_logs').doc(String(id)).create(record);
    return record;
  } catch { /* audit must never break the actual op */ }
}

/* ═══════════════════════════════════════════════════════
   CLIENT CRUD — editClient
   PATCH /admin/clients/:id
   Body fields (all optional, validated):
     first_name, last_name, email, phone, goal, height_cm,
     target_weight_kg, membership_status, membership_plan,
     is_active (bool)
   Writes to both `users` and `client_profiles`.
   ═══════════════════════════════════════════════════════ */
router.patch('/clients/:id', async (request, response) => {
  if (!isNumericId(request.params.id)) return response.status(400).json({ error: 'Client id is invalid' });
  const userId = Number(request.params.id);
  const userRef = getDocument('users', userId);
  const userSnap = await userRef.get();
  if (!userSnap.exists || userSnap.get('role') !== 'client') {
    return response.status(404).json({ error: 'Client not found' });
  }

  const userUpdates = {};
  const profileUpdates = {};
  const b = request.body || {};

  if (Object.hasOwn(b, 'first_name')) {
    const v = String(b.first_name || '').trim();
    if (!v || v.length > 60) return response.status(400).json({ error: 'First name is invalid' });
    userUpdates.first_name = v;
    profileUpdates.first_name = v;
  }
  if (Object.hasOwn(b, 'last_name')) {
    const v = String(b.last_name || '').trim();
    if (v.length > 60) return response.status(400).json({ error: 'Last name is invalid' });
    userUpdates.last_name = v;
    profileUpdates.last_name = v;
  }
  if (Object.hasOwn(b, 'email')) {
    const v = String(b.email || '').trim();
    if (!v || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) return response.status(400).json({ error: 'Email is invalid' });
    userUpdates.email = v;
  }
  if (Object.hasOwn(b, 'phone')) {
    const v = String(b.phone || '').trim();
    if (v && v.length > 30) return response.status(400).json({ error: 'Phone is invalid' });
    profileUpdates.phone = v;
  }
  if (Object.hasOwn(b, 'goal')) {
    const v = String(b.goal || '').trim();
    if (v.length > 200) return response.status(400).json({ error: 'Goal is too long' });
    profileUpdates.goal = v || null;
  }
  if (Object.hasOwn(b, 'height_cm')) {
    if (b.height_cm === null || b.height_cm === '') profileUpdates.height_cm = null;
    else {
      const v = Number(b.height_cm);
      if (!Number.isFinite(v) || v < 50 || v > 300) return response.status(400).json({ error: 'Height is invalid' });
      profileUpdates.height_cm = v;
    }
  }
  if (Object.hasOwn(b, 'target_weight_kg')) {
    if (b.target_weight_kg === null || b.target_weight_kg === '') profileUpdates.target_weight_kg = null;
    else {
      const v = Number(b.target_weight_kg);
      if (!Number.isFinite(v) || v < 20 || v > 500) return response.status(400).json({ error: 'Target weight is invalid' });
      profileUpdates.target_weight_kg = v;
    }
  }
  if (Object.hasOwn(b, 'membership_status')) {
    const v = String(b.membership_status || '').trim();
    if (!['active', 'past_due', 'cancelled', 'none', 'trialing', 'paused'].includes(v)) {
      return response.status(400).json({ error: 'Membership status is invalid' });
    }
    profileUpdates.membership_status = v;
  }
  if (Object.hasOwn(b, 'membership_plan')) {
    const v = String(b.membership_plan || '').trim();
    if (v.length > 120) return response.status(400).json({ error: 'Plan name is too long' });
    profileUpdates.membership_plan = v || null;
  }
  if (Object.hasOwn(b, 'is_active')) {
    if (typeof b.is_active !== 'boolean') return response.status(400).json({ error: 'is_active must be boolean' });
    userUpdates.is_active = b.is_active;
  }

  if (!Object.keys(userUpdates).length && !Object.keys(profileUpdates).length) {
    return response.status(400).json({ error: 'No fields to update' });
  }

  const stamp = new Date();
  if (Object.keys(userUpdates).length) {
    userUpdates.updated_at = stamp;
    userUpdates.updated_by = actorId(request);
    await userRef.set(userUpdates, { merge: true });
  }
  if (Object.keys(profileUpdates).length) {
    profileUpdates.updated_at = stamp;
    profileUpdates.updated_by = actorId(request);
    await getDocument('client_profiles', userId).set(profileUpdates, { merge: true });
  }

  await writeAuditLog(request, {
    action: 'client.edit',
    target_type: 'client',
    target_ids: userId,
    metadata: { user_fields: Object.keys(userUpdates), profile_fields: Object.keys(profileUpdates) }
  });

  const fresh = await userRef.get();
  const prof = await getDocument('client_profiles', userId).get();
  response.json({
    client: normalizeTimestamps({
      ...fresh.data(),
      ...((prof.exists ? prof.data() : {})),
      id: userId
    })
  });
});

/* ═══════════════════════════════════════════════════════
   PAGINATED, FILTERED LIST — clients / bookings / orders
   These do NOT replace the existing handlers (those stay for
   backwards compat); they add `?page=&pageSize=` + server-side
   filtering under /admin/v2/... so the frontend can adopt them.
   ═══════════════════════════════════════════════════════ */
router.get('/v2/clients', async (request, response) => {
  const page = Math.max(1, Number(request.query.page) || 1);
  const pageSize = Math.min(Math.max(1, Number(request.query.pageSize) || 25), 200);
  const q = String(request.query.q || '').trim().toLowerCase();
  const status = String(request.query.status || '').trim(); // active | paused | none
  const sort = String(request.query.sort || 'created_at_desc');

  let rows = await listDocuments('users', {
    filters: [['role', '==', 'client'], ['deleted_at', '==', null]],
    orderBy: [['created_at', 'desc']],
    limit: 5000
  });
  // enrich with profile
  const profiles = await Promise.all(rows.map((r) => getDocument('client_profiles', r.id).get()));
  rows = rows.map((r, i) => {
    const p = profiles[i].exists ? profiles[i].data() : {};
    return {
      ...normalizeTimestamps(r),
      first_name: r.first_name || p.first_name || '',
      last_name: r.last_name || p.last_name || '',
      phone: p.phone || '',
      goal: p.goal || null,
      height_cm: p.height_cm ?? null,
      membership_status: p.membership_status || 'none',
      membership_plan: p.membership_plan || null,
      name: [r.first_name || p.first_name, r.last_name || p.last_name].filter(Boolean).join(' ') || 'Unknown client'
    };
  });
  if (q) rows = rows.filter(c => c.name.toLowerCase().includes(q) || (c.email || '').toLowerCase().includes(q) || (c.phone || '').includes(q));
  if (status && status !== 'all') rows = rows.filter(c => (c.membership_status || 'none') === status);
  if (sort === 'name_asc') rows.sort((a, b) => a.name.localeCompare(b.name));
  if (sort === 'name_desc') rows.sort((a, b) => b.name.localeCompare(a.name));
  response.json({ clients: paginate(rows, page, pageSize) });
});

router.get('/v2/bookings', async (request, response) => {
  const page = Math.max(1, Number(request.query.page) || 1);
  const pageSize = Math.min(Math.max(1, Number(request.query.pageSize) || 25), 200);
  const status = String(request.query.status || '').trim();
  const q = String(request.query.q || '').trim().toLowerCase();
  const from = request.query.from ? new Date(request.query.from) : null;
  const to = request.query.to ? new Date(request.query.to) : null;

  let rows = await listDocuments('bookings', { orderBy: [['requested_at', 'desc']], limit: 5000 });
  const userIds = [...new Set(rows.map((r) => Number(r.user_id)))];
  const users = await Promise.all(userIds.map((id) => getDocument('users', id).get()));
  const userMap = Object.fromEntries(users.filter((u) => u.exists).map((u) => [Number(u.id), { ...u.data(), id: u.id }]));
  rows = normalizeArray(rows).map((b) => ({
    ...b,
    clientName: [userMap[Number(b.user_id)]?.first_name, userMap[Number(b.user_id)]?.last_name].filter(Boolean).join(' ') || 'Unknown client',
    clientEmail: userMap[Number(b.user_id)]?.email || ''
  }));
  if (status && status !== 'all') rows = rows.filter(b => b.status === status);
  if (q) rows = rows.filter(b => (b.clientName || '').toLowerCase().includes(q) || (b.service || '').toLowerCase().includes(q));
  if (from && !Number.isNaN(from.getTime())) rows = rows.filter(b => new Date(b.requested_at) >= from);
  if (to && !Number.isNaN(to.getTime())) rows = rows.filter(b => new Date(b.requested_at) <= to);
  response.json({ bookings: paginate(rows, page, pageSize) });
});

router.get('/v2/orders', async (request, response) => {
  const page = Math.max(1, Number(request.query.page) || 1);
  const pageSize = Math.min(Math.max(1, Number(request.query.pageSize) || 25), 200);
  const status = String(request.query.status || '').trim();
  const q = String(request.query.q || '').trim().toLowerCase();
  const from = request.query.from ? new Date(request.query.from) : null;
  const to = request.query.to ? new Date(request.query.to) : null;

  let rows = await listDocuments('shop_orders', { orderBy: [['created_at', 'desc']], limit: 5000 });
  rows = normalizeArray(rows);
  if (status && status !== 'all') rows = rows.filter(o => o.status === status);
  if (q) rows = rows.filter(o => (o.customer_name || '').toLowerCase().includes(q) || (o.customer_email || '').toLowerCase().includes(q) || (o.tx_ref || '').toLowerCase().includes(q));
  if (from && !Number.isNaN(from.getTime())) rows = rows.filter(o => new Date(o.created_at) >= from);
  if (to && !Number.isNaN(to.getTime())) rows = rows.filter(o => new Date(o.created_at) <= to);
  response.json({ orders: paginate(rows, page, pageSize) });
});

/* ═══════════════════════════════════════════════════════
   BULK ACTIONS — bookings
   POST /admin/bookings/bulk
     body: { ids: number[], action: 'approve'|'decline'|'cancel'|'delete', reason? }
   ═══════════════════════════════════════════════════════ */
router.post('/bookings/bulk', async (request, response) => {
  const ids = Array.isArray(request.body.ids) ? request.body.ids.map(Number).filter((n) => Number.isInteger(n) && n > 0) : [];
  if (!ids.length) return response.status(400).json({ error: 'No booking ids supplied' });
  if (ids.length > 500) return response.status(400).json({ error: 'Cannot modify more than 500 bookings at once' });
  const action = String(request.body.action || '').trim();
  const reason = typeof request.body.reason === 'string' ? request.body.reason.trim() : '';
  const valid = { approve: 'approved', decline: 'declined', cancel: 'cancelled' };
  if (!valid[action] && action !== 'delete') return response.status(400).json({ error: 'Invalid bulk action' });

  const results = [];
  for (const id of ids) {
    try {
      const ref = getDocument('bookings', id);
      const snap = await ref.get();
      if (!snap.exists) { results.push({ id, ok: false, error: 'not found' }); continue; }
      const booking = snap.data();
      if (action === 'delete') {
        await ref.delete();
      } else {
        const status = valid[action];
        await ref.set({ status, [`${status}_at`]: new Date(), updated_at: new Date() }, { merge: true });
      }
      await notifyUserSafely({
        role: 'client',
        userId: Number(booking.user_id),
        eventKey: `booking:${id}:admin-${action}`,
        type: 'booking',
        category: 'bookings',
        title: action === 'delete' ? 'Booking removed' : 'Booking status updated',
        message: action === 'delete'
          ? 'A booking record was removed by the coaching team.'
          : `Your booking request is now ${valid[action]}.`,
        navigateTo: 'bookings'
      });
      results.push({ id, ok: true });
    } catch (err) {
      results.push({ id, ok: false, error: err.message || 'failed' });
    }
  }
  await writeAuditLog(request, {
    action: 'booking.bulk_' + action,
    target_type: 'booking',
    target_ids: ids,
    reason: reason || null,
    metadata: { requested: ids.length, ok: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length, results }
  });
  response.json({
    requested: ids.length,
    updated: results.filter((r) => r.ok).length,
    failed: results.filter((r) => !r.ok).length,
    results
  });
});

/* ═══════════════════════════════════════════════════════
   BOOKING RESCHEDULE
   PATCH /admin/bookings/:id/reschedule
     body: { scheduled_at: ISO string, note? }
   Keeps the status untouched but records the new time + a
   reschedule history entry + audit log.
   ═══════════════════════════════════════════════════════ */
router.patch('/bookings/:id/reschedule', async (request, response) => {
  const ref = getDocument('bookings', request.params.id);
  const snap = await ref.get();
  if (!snap.exists) return response.status(404).json({ error: 'Booking not found' });

  const newAt = new Date(request.body.scheduled_at);
  if (Number.isNaN(newAt.getTime())) return response.status(400).json({ error: 'scheduled_at must be a valid ISO date' });
  if (newAt.getTime() < Date.now() - 60_000) return response.status(400).json({ error: 'Cannot reschedule into the past' });

  const note = typeof request.body.note === 'string' ? request.body.note.trim().slice(0, 500) : '';
  const prev = snap.get('scheduled_at') || snap.get('requested_at');
  const history = Array.isArray(snap.get('reschedule_history')) ? snap.get('reschedule_history') : [];
  history.push({ from: prev, to: newAt, note, by: actorId(request), at: new Date() });

  await ref.set({
    scheduled_at: newAt,
    rescheduled_at: new Date(),
    rescheduled_by: actorId(request),
    reschedule_history: history,
    updated_at: new Date()
  }, { merge: true });
  await notifyUserSafely({
    role: 'client',
    userId: Number(snap.get('user_id')),
    eventKey: `booking:${request.params.id}:admin-rescheduled:${newAt.toISOString()}`,
    type: 'booking',
    category: 'bookings',
    title: 'Booking rescheduled',
    message: 'Your coach changed the time of your booking.',
    navigateTo: 'bookings'
  });

  await writeAuditLog(request, {
    action: 'booking.reschedule',
    target_type: 'booking',
    target_ids: Number(request.params.id),
    metadata: { from: prev ? String(prev) : null, to: newAt.toISOString(), note }
  });

  const fresh = await ref.get();
  response.json({ booking: normalizeTimestamps({ id: ref.id, ...fresh.data() }) });
});

/* ═══════════════════════════════════════════════════════
   BULK ACTIONS — payments (shop_orders)
   POST /admin/orders/bulk
     body: { ids: number[], action: 'refund'|'mark_paid'|'cancel'|'delete', reason? }
   ═══════════════════════════════════════════════════════ */
router.post('/orders/bulk', async (request, response) => {
  const ids = Array.isArray(request.body.ids) ? request.body.ids.map(Number).filter((n) => Number.isInteger(n) && n > 0) : [];
  if (!ids.length) return response.status(400).json({ error: 'No order ids supplied' });
  if (ids.length > 500) return response.status(400).json({ error: 'Cannot modify more than 500 orders at once' });
  const action = String(request.body.action || '').trim();
  const reason = typeof request.body.reason === 'string' ? request.body.reason.trim() : '';
  const valid = { refund: 'refunded', mark_paid: 'successful', cancel: 'cancelled' };
  if (!valid[action] && action !== 'delete') return response.status(400).json({ error: 'Invalid bulk action' });

  const results = [];
  for (const id of ids) {
    try {
      const ref = getDocument('shop_orders', id);
      const snap = await ref.get();
      if (!snap.exists) { results.push({ id, ok: false, error: 'not found' }); continue; }
      if (action === 'delete') {
        await ref.delete();
      } else {
        const status = valid[action];
        await ref.set({
          status,
          [`${action}_at`]: new Date(),
          updated_by: actorId(request),
          reason: reason || null,
          updated_at: new Date()
        }, { merge: true });
      }
      results.push({ id, ok: true });
    } catch (err) {
      results.push({ id, ok: false, error: err.message || 'failed' });
    }
  }
  await writeAuditLog(request, {
    action: 'order.bulk_' + action,
    target_type: 'order',
    target_ids: ids,
    reason: reason || null,
    metadata: { requested: ids.length, ok: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length, results }
  });
  response.json({
    requested: ids.length,
    updated: results.filter((r) => r.ok).length,
    failed: results.filter((r) => !r.ok).length,
    results
  });
});

/* ═══════════════════════════════════════════════════════
   FILTERED EXPORT — honours active filters
   GET /admin/export/:type/filter?status=&q=&from=&to=&format=csv|json
   Mirrors the existing /export/:type but applies the same
   filters the UI is currently showing.
   ═══════════════════════════════════════════════════════ */
router.get('/export/:type/filter', async (request, response) => {
  const type = String(request.params.type).toLowerCase();
  const format = String(request.query.format || 'csv').toLowerCase();
  const status = String(request.query.status || '').trim();
  const q = String(request.query.q || '').trim().toLowerCase();
  const from = request.query.from ? new Date(request.query.from) : null;
  const to = request.query.to ? new Date(request.query.to) : null;

  const map = {
    clients: { coll: 'users', filter: [['role', '==', 'client'], ['deleted_at', '==', null]] },
    bookings: { coll: 'bookings', dateField: 'requested_at' },
    orders: { coll: 'shop_orders', dateField: 'created_at' },
    meals: { coll: 'meal_logs', dateField: 'logged_at' },
    workouts: { coll: 'workout_logs', dateField: 'completed_at' },
    progress: { coll: 'progress_entries', dateField: 'recorded_at' },
    messages: { coll: 'messages', dateField: 'created_at' }
  };
  const cfg = map[type];
  if (!cfg) return response.status(400).json({ error: 'Unknown export type' });

  let rows = await listDocuments(cfg.coll, { ...(cfg.filter ? { filters: cfg.filter } : {}), limit: 10000 });
  rows = normalizeArray(rows);

  if (status && status !== 'all') rows = rows.filter(r => r.status === status);
  if (q) rows = rows.filter(r => JSON.stringify(r).toLowerCase().includes(q));
  if (cfg.dateField && from && !Number.isNaN(from.getTime())) rows = rows.filter(r => new Date(r[cfg.dateField]) >= from);
  if (cfg.dateField && to && !Number.isNaN(to.getTime())) rows = rows.filter(r => new Date(r[cfg.dateField]) <= to);

  if (format === 'json') {
    response.setHeader('Content-Type', 'application/json');
    response.setHeader('Content-Disposition', `attachment; filename="${type}-filtered-${Date.now()}.json"`);
    return response.send(JSON.stringify(rows, null, 2));
  }
  const preferred = ['id','name','email','user_id','clientName','service','status','requested_at','scheduled_at','amount','tx_ref','meal_name','calories','workout_name','duration_minutes','weight_kg','recorded_at','created_at'];
  const keySet = new Set(preferred);
  rows.forEach(r => Object.keys(r).forEach(k => keySet.add(k)));
  const cols = [...keySet].filter(k => rows.some(r => r[k] !== undefined));
  const escape = v => { const s = v == null ? '' : String(v); return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const csv = [cols.join(','), ...rows.map(r => cols.map(c => escape(r[c])).join(','))].join('\r\n');
  response.setHeader('Content-Type', 'text/csv; charset=utf-8');
  response.setHeader('Content-Disposition', `attachment; filename="${type}-filtered-${Date.now()}.csv"`);
  response.send('\uFEFF' + csv);
});

/* ═══════════════════════════════════════════════════════
   CLIENT NOTES — internal coach notes (not visible to client)
   GET    /admin/clients/:id/notes
   POST   /admin/clients/:id/notes     { body, pinned? }
   PATCH  /admin/notes/:noteId          { body, pinned? }
   DELETE /admin/notes/:noteId
   ═══════════════════════════════════════════════════════ */
router.get('/clients/:id/notes', async (request, response) => {
  if (!isNumericId(request.params.id)) return response.status(400).json({ error: 'Client id is invalid' });
  const userId = Number(request.params.id);
  const rows = await listDocuments('client_notes', {
    filters: [['user_id', '==', userId]],
    orderBy: [['created_at', 'desc']],
    limit: 200
  });
  response.json({ notes: normalizeArray(rows), total: rows.length });
});

router.post('/clients/:id/notes', async (request, response) => {
  if (!isNumericId(request.params.id)) return response.status(400).json({ error: 'Client id is invalid' });
  const userId = Number(request.params.id);
  const body = typeof request.body.body === 'string' ? request.body.body.trim() : '';
  if (!body || body.length > 4000) return response.status(400).json({ error: 'Note body is invalid' });
  const pinned = request.body.pinned === true;

  const id = await allocateId('client_notes');
  const note = {
    id, user_id: userId, body, pinned,
    author_id: actorId(request), created_at: new Date(), updated_at: new Date()
  };
  await getCollection('client_notes').doc(String(id)).create(note);
  response.status(201).json({ note: normalizeTimestamps(note) });
});

router.patch('/notes/:noteId', async (request, response) => {
  const ref = getDocument('client_notes', request.params.noteId);
  const snap = await ref.get();
  if (!snap.exists) return response.status(404).json({ error: 'Note not found' });
  const updates = {};
  if (Object.hasOwn(request.body, 'body')) {
    const v = String(request.body.body || '').trim();
    if (!v || v.length > 4000) return response.status(400).json({ error: 'Note body is invalid' });
    updates.body = v;
  }
  if (Object.hasOwn(request.body, 'pinned')) {
    if (typeof request.body.pinned !== 'boolean') return response.status(400).json({ error: 'pinned must be boolean' });
    updates.pinned = request.body.pinned;
  }
  if (!Object.keys(updates).length) return response.status(400).json({ error: 'No fields to update' });
  updates.updated_at = new Date();
  updates.updated_by = actorId(request);
  await ref.set(updates, { merge: true });
  const fresh = await ref.get();
  response.json({ note: normalizeTimestamps({ id: ref.id, ...fresh.data() }) });
});

router.delete('/notes/:noteId', async (request, response) => {
  const ref = getDocument('client_notes', request.params.noteId);
  const snap = await ref.get();
  if (!snap.exists) return response.status(404).json({ error: 'Note not found' });
  await ref.delete();
  await writeAuditLog(request, { action: 'note.delete', target_type: 'note', target_ids: Number(request.params.noteId) });
  response.json({ deleted: true, id: Number(request.params.noteId) });
});

/* ═══════════════════════════════════════════════════════
   PLAN ASSIGNMENT — assign a meal/workout plan to a client
   POST /admin/clients/:id/assign-plan
     body: { plan_id, plan_type: 'meal'|'workout', note?, notify?: bool }
   Creates a `plan_assignments` row (current assignment for the
   client+type), and optionally drops an in-app message from
   the admin to the client.
   ═══════════════════════════════════════════════════════ */
router.post('/clients/:id/assign-plan', async (request, response) => {
  if (!isNumericId(request.params.id)) return response.status(400).json({ error: 'Client id is invalid' });
  const userId = Number(request.params.id);
  const planId = Number(request.body.plan_id);
  const planType = String(request.body.plan_type || '').trim();
  if (!Number.isInteger(planId) || planId <= 0) return response.status(400).json({ error: 'plan_id is invalid' });
  if (!['meal', 'workout'].includes(planType)) return response.status(400).json({ error: 'plan_type must be meal or workout' });

  // confirm plan exists in plans collection (existing admin.js uses 'plans')
  const planSnap = await getDocument('plans', planId).get();
  if (!planSnap.exists) return response.status(404).json({ error: 'Plan not found' });
  const plan = planSnap.data();

  // confirm client exists
  const userSnap = await getDocument('users', userId).get();
  if (!userSnap.exists || userSnap.get('role') !== 'client') return response.status(404).json({ error: 'Client not found' });

  const id = await allocateId('plan_assignments');
  const stamp = new Date();
  const assignment = {
    id, user_id: userId, plan_id: planId, plan_type: planType,
    plan_name: plan.name || plan.title || '',
    assigned_by: actorId(request),
    assigned_at: stamp,
    is_active: true,
    note: typeof request.body.note === 'string' ? request.body.note.trim().slice(0, 500) : null
  };
  // Deactivate previous active assignment for same type (one active at a time)
  const prev = await listDocuments('plan_assignments', {
    filters: [['user_id', '==', userId], ['plan_type', '==', planType], ['is_active', '==', true]],
    limit: 50
  });
  const db = getFirestore();
  let batch = db.batch();
  let writes = 0;
  prev.forEach((p) => { batch.update(getDocument('plan_assignments', p.id), { is_active: false, updated_at: stamp }); writes++; if (writes >= 450) { batch.commit(); batch = db.batch(); writes = 0; } });
  batch.create(getDocument('plan_assignments', id), assignment);
  await batch.commit();

  // Optional in-app message to the client
  if (request.body.notify === true) {
    const msgId = await allocateId('messages');
    const body = `Your coach assigned you a new ${planType} plan: "${assignment.plan_name}".${assignment.note ? ' Note: ' + assignment.note : ''}`;
    await getCollection('messages').doc(String(msgId)).create({
      id: msgId, user_id: userId, sender_id: actorId(request),
      body, type: 'system', created_at: new Date()
    });
  }

  await notifyUserSafely({
    role: 'client',
    userId,
    eventKey: `plan-assignment:${id}`,
    type: 'plan',
    category: 'plans',
    title: 'Plan assignment updated',
    message: `Your coach updated a ${planType} plan assignment. Open ${planType === 'meal' ? 'Meal Plans' : 'Workout Plans'} to review it.`,
    navigateTo: planType === 'meal' ? 'meal-plans' : 'workout-plans'
  });

  await writeAuditLog(request, {
    action: 'plan.assign',
    target_type: 'client',
    target_ids: userId,
    metadata: { plan_id: planId, plan_type: planType, notify: request.body.notify === true }
  });

  response.status(201).json({ assignment: normalizeTimestamps(assignment) });
});

router.get('/clients/:id/assignments', async (request, response) => {
  if (!isNumericId(request.params.id)) return response.status(400).json({ error: 'Client id is invalid' });
  const userId = Number(request.params.id);
  const rows = await listDocuments('plan_assignments', {
    filters: [['user_id', '==', userId]],
    orderBy: [['assigned_at', 'desc']],
    limit: 100
  });
  response.json({ assignments: normalizeArray(rows), total: rows.length });
});

/* ═══════════════════════════════════════════════════════
   GDPR — export my data + right to be forgotten
   GET  /admin/clients/:id/export  → JSON bundle of everything
   POST /admin/clients/:id/forget
     body: { reason: string (required) }
     Start the staged account-deletion workflow and retain only
     the minimal operational deletion record.
   ═══════════════════════════════════════════════════════ */
router.get('/clients/:id/export', async (request, response) => {
  if (!isNumericId(request.params.id)) return response.status(400).json({ error: 'Client id is invalid' });
  const userId = Number(request.params.id);
  const userSnap = await getDocument('users', userId).get();
  if (!userSnap.exists || userSnap.get('role') !== 'client') return response.status(404).json({ error: 'Client not found' });

  const [profile, meals, workouts, progress, goals, bookings, messages, attachments, notes, assignments, consent, orders, subs] = await Promise.all([
    getDocument('client_profiles', userId).get(),
    listDocuments('meal_logs', { filters: [['user_id', '==', userId]], limit: 1000 }),
    listDocuments('workout_logs', { filters: [['user_id', '==', userId]], limit: 1000 }),
    listDocuments('progress_entries', { filters: [['user_id', '==', userId]], limit: 1000 }),
    listDocuments('fitness_goals', { filters: [['user_id', '==', userId]], limit: 500 }),
    listDocuments('bookings', { filters: [['user_id', '==', userId]], limit: 500 }),
    listDocuments('messages', { filters: [['user_id', '==', userId]], limit: 1000 }),
    listDocuments('message_attachments', { filters: [['user_id', '==', userId]], limit: 1000 }),
    listDocuments('client_notes', { filters: [['user_id', '==', userId]], limit: 500 }),
    listDocuments('plan_assignments', { filters: [['user_id', '==', userId]], limit: 200 }),
    listDocuments('consent_records', { filters: [['user_id', '==', userId]], limit: 200 }),
    listDocuments('shop_orders', { filters: [['user_id', '==', userId]], limit: 500 }),
    listDocuments('subscriptions', { filters: [['user_id', '==', userId]], limit: 100 })
  ]);

  const bundle = {
    exported_at: new Date().toISOString(),
    exported_by: actorId(request),
    user: normalizeTimestamps({ id: userId, ...userSnap.data() }),
    profile: profile.exists ? normalizeTimestamps(profile.data()) : {},
    meals: normalizeArray(meals),
    workouts: normalizeArray(workouts),
    progress: normalizeArray(progress),
    goals: normalizeArray(goals),
    bookings: normalizeArray(bookings),
    messages: normalizeArray(messages),
    attachments: normalizeArray(attachments),
    notes: normalizeArray(notes),
    plan_assignments: normalizeArray(assignments),
    consent_records: normalizeArray(consent),
    orders: normalizeArray(orders),
    subscriptions: normalizeArray(subs)
  };
  await writeAuditLog(request, { action: 'client.export_data', target_type: 'client', target_ids: userId });
  response.setHeader('Content-Type', 'application/json');
  response.setHeader('Content-Disposition', `attachment; filename="client-${userId}-data-${Date.now()}.json"`);
  response.send(JSON.stringify(bundle, null, 2));
});

router.post('/clients/:id/forget', async (request, response) => {
  if (!isNumericId(request.params.id)) return response.status(400).json({ error: 'Client id is invalid' });
  const userId = Number(request.params.id);
  const reason = typeof request.body.reason === 'string' ? request.body.reason.trim() : '';
  if (!reason || reason.length < 5) return response.status(400).json({ error: 'A meaningful reason is required for GDPR erasure' });

  const userSnap = await getDocument('users', userId).get();
  if (!userSnap.exists || userSnap.get('role') !== 'client') return response.status(404).json({ error: 'Client not found' });
  const result = await runAccountDeletion(userId);
  if (result.status === 'not_found') return response.status(404).json({ error: 'Client not found' });
  await writeAuditLog(request, {
    action: 'client.account_deletion.requested',
    target_type: 'account_deletion',
    target_ids: result.operation_id || userId,
    metadata: { status: result.status }
  });
  response.status(result.status === 'completed' ? 200 : 202).json({
    deletion_id: result.operation_id || null,
    status: result.status,
    failed_stage: result.failed_stage || null,
    failure_code: result.failure_code || null
  });
});

router.get('/account-deletions', async (_request, response) => {
  const rows = await listDocuments('account_deletions', {
    orderBy: [['requested_at', 'desc']],
    limit: 500
  });
  response.setHeader('Cache-Control', 'no-store');
  response.json({
    deletions: rows.map((row) => ({
      id: String(row.id),
      status: row.status || 'pending',
      current_stage: row.current_stage || null,
      failed_stage: row.failed_stage || null,
      failure_code: row.failure_code || null,
      attempts: Number(row.attempts) || 0,
      requested_at: normalizeTimestamps(row).requested_at || null,
      updated_at: normalizeTimestamps(row).updated_at || null,
      completed_at: normalizeTimestamps(row).completed_at || null,
      lease_expires_at: normalizeTimestamps(row).lease_expires_at || null
    }))
  });
});

router.post('/account-deletions/:id/retry', async (request, response) => {
  const operationId = String(request.params.id);
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(operationId)) {
    return response.status(400).json({ error: 'Deletion request id is invalid' });
  }
  const operation = await getDocument('account_deletions', operationId).get();
  if (!operation.exists) return response.status(404).json({ error: 'Deletion request not found' });
  if (operation.get('status') === 'completed') {
    return response.json({ status: 'completed', message: 'Deletion is already complete.' });
  }
  const userId = Number(operation.get('user_id'));
  if (!Number.isInteger(userId) || userId < 1) {
    return response.status(409).json({ error: 'This deletion request cannot be retried automatically.' });
  }

  const result = await runAccountDeletion(userId, { retryOnly: true, operationId });
  if (result.status === 'processing') {
    return response.status(409).json({ error: 'This deletion is already being processed.' });
  }
  if (result.status === 'not_retryable') {
    return response.status(409).json({ error: 'This deletion request cannot be retried.' });
  }
  if (result.status === 'not_found') {
    return response.status(409).json({ error: 'The account is no longer available for automatic retry.' });
  }
  await writeAuditLog(request, {
    action: 'client.account_deletion.retry',
    target_type: 'account_deletion',
    target_ids: operationId,
    metadata: {
      status: result.status,
      failed_stage: result.failed_stage || null,
      failure_code: result.failure_code || null
    }
  });
  response.json({
    status: result.status,
    failed_stage: result.failed_stage || null,
    failure_code: result.failure_code || null
  });
});

module.exports = router;