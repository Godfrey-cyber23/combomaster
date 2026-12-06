/**
 * routes/admin-comms.js — ComboMaster admin communications & client lifecycle
 * ---------------------------------------------------------------------------
 * Drop-in router that extends the existing admin API with:
 *
 *   • Client lifecycle   — soft-delete, restore, hard-purge, bulk delete
 *   • Audit log           — every destructive / sensitive action is recorded
 *   • Consent tracking    — per-channel (sms/email) opt-in records, legally
 *                           required before any bulk send
 *   • Message templates   — reusable SMS/email bodies with {{placeholders}}
 *   • Outbound campaigns  — individual + bulk SMS/email sends with per-
 *                           recipient delivery status (queued → sent →
 *                           delivered → failed → bounced)
 *   • Delivery receipt    — webhook ingress for provider status callbacks
 *
 * Style: matches routes/admin.js exactly — same firestore helpers, same
 * error shape `response.status(N).json({ error })`, no try/catch around
 * handlers (the global error handler in app.js catches rejects), IDs from
 * `allocateId`, auth identity via `Number(request.auth.sub)`.
 *
 * Wire-up: add ONE line in app.js after the existing admin mount:
 *   app.use('/api/admin', require('./routes/admin-comms'));
 * (See INTEGRATION.md.)
 *
 * New Firestore collections introduced (created on first use):
 *   audit_logs, consent_records, message_templates, comms_campaigns,
 *   comms_recipients, comms_events
 */

const express = require('express');
const crypto = require('node:crypto');
const {
  allocateId,
  getCollection,
  getDocument,
  getFirestore,
  listDocuments
} = require('../firestore');
const { requireAuth, requireRole } = require('../middleware/auth');
const smsProvider = require('../providers/sms');
const emailProvider = require('../providers/email');

const router = express.Router();
router.use(requireAuth, requireRole('admin'));

/* ═══════════════════════════════════════════════════════
   SHARED HELPERS — kept local so this file is self-contained;
   the existing admin.js copies of these could be exported
   and re-used later, but duplicating avoids touching the
   existing file during a feature add.
   ═══════════════════════════════════════════════════════ */
const TIMESTAMP_FIELDS = [
  'recorded_at', 'logged_at', 'completed_at',
  'requested_at', 'created_at', 'updated_at',
  'cancelled_at', 'approved_at', 'declined_at',
  'deleted_at', 'restored_at', 'sent_at', 'delivered_at',
  'failed_at', 'bounced_at', 'scheduled_for', 'opted_in_at',
  'opted_out_at', 'expires_at'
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

function isNumericId(value) {
  return /^\d+$/.test(String(value));
}

/** Resolve the authenticated admin id the same way existing handlers do. */
function actorId(request) {
  return Number(request.auth.sub);
}

/** Get client ip, respecting the `trust proxy` setting in app.js. */
function clientIp(request) {
  return (request.ip || request.socket?.remoteAddress || 'unknown').toString();
}

/* ═══════════════════════════════════════════════════════
   AUDIT LOG — append-only. Every destructive or sensitive
   action writes one row. Nothing in this module deletes or
   edits audit_logs.
   ═══════════════════════════════════════════════════════ */
async function writeAuditLog(request, entry) {
  const id = await allocateId('audit_logs');
  const record = {
    id,
    actor_id: actorId(request),
    actor_ip: clientIp(request),
    action: entry.action,                 // e.g. 'client.delete'
    target_type: entry.target_type || null,  // 'client' | 'campaign' | 'consent' ...
    target_ids: Array.isArray(entry.target_ids) ? entry.target_ids : (entry.target_ids ? [entry.target_ids] : []),
    reason: entry.reason || null,
    metadata: entry.metadata || {},
    request_id: request.id || null,       // set by the request-id middleware in app.js
    created_at: new Date()
  };
  await getCollection('audit_logs').doc(String(id)).create(record);
  return record;
}

/* ═══════════════════════════════════════════════════════
   PLACEHOLDER RENDERING — supports {{first_name}}, {{name}},
   {{email}}, {{phone}}, {{plan}}, {{amount_due}}, plus any
   custom key passed in `vars`. Unknown placeholders are left
   intact (NOT silently blanked) so the admin can see a typo.
   ═══════════════════════════════════════════════════════ */
const PLACEHOLDER_RE = /\{\{\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*\}\}/g;

function renderTemplate(text, context = {}) {
  if (typeof text !== 'string') return '';
  return text.replace(PLACEHOLDER_RE, (match, key) => {
    if (Object.prototype.hasOwnProperty.call(context, key)) {
      const v = context[key];
      return v === null || v === undefined ? '' : String(v);
    }
    return match; // unknown → leave the {{placeholder}} visible
  });
}

function templateContextFor(client, extra = {}) {
  const first = (client.name || '').split(' ')[0] || 'there';
  return {
    first_name: first,
    name: client.name || '',
    email: client.email || '',
    phone: client.phone || '',
    plan: client.membership_plan || '',
    amount_due: client.amount_due || '',
    ...extra
  };
}

/* ═══════════════════════════════════════════════════════
   SOFT-DELETE GUARD WINDOW
   A soft-deleted client's records are retained for this
   many days before being eligible for hard purge. 30 days
   matches the EU GDPR "right to be forgotten" grace and the
   client undo window documented in the spec.
   ═══════════════════════════════════════════════════════ */
const SOFT_DELETE_RETENTION_DAYS = 30;

/* ═══════════════════════════════════════════════════════
   CLIENT LIFECYCLE — DELETE / RESTORE / PURGE
   Soft-delete is the default. Hard purge requires an
   explicit `?purge=true` AND a reason, AND is blocked if the
   client has a currently-active paid subscription (must be
   cancelled/refunded first).
   ═══════════════════════════════════════════════════════ */

/**
 * DELETE /admin/clients/:id
 *   body: { reason?: string, purge?: boolean }
 * Default = soft delete. The user record is flagged with
 * `deleted_at` + `deleted_by`; the role is preserved so the
 * row stops appearing in GET /admin/clients (which filters on
 * `deleted_at == null`). Restorable within the retention
 * window.
 *
 * If `purge` is true, performs a HARD delete of the user and
 * all related collections. Requires `reason`. Blocked if the
 * client has an active paid subscription.
 */
router.delete('/clients/:id', async (request, response) => {
  if (!isNumericId(request.params.id)) {
    return response.status(400).json({ error: 'Client id is invalid' });
  }
  const userId = Number(request.params.id);
  const reason = typeof request.body.reason === 'string' ? request.body.reason.trim() : '';
  const purge = request.body.purge === true || request.body.purge === 'true';

  const userRef = getDocument('users', userId);
  const userSnap = await userRef.get();
  if (!userSnap.exists || userSnap.get('role') !== 'client') {
    return response.status(404).json({ error: 'Client not found' });
  }

  // Idempotent: already soft-deleted and not asked to purge → no-op success.
  const existingDeletedAt = userSnap.get('deleted_at');
  if (existingDeletedAt && !purge) {
    return response.json({ deleted: true, soft: true, already: true, user_id: userId });
  }

  if (purge) {
    if (!reason) {
      return response.status(400).json({ error: 'A reason is required to permanently purge a client' });
    }

    // Guard: block purge of an active paid subscription.
    const subs = await listDocuments('subscriptions', {
      filters: [['user_id', '==', userId], ['status', 'in', ['active', 'trialing']]],
      limit: 50
    });
    if (subs.some(s => s.status === 'active' || s.status === 'trialing')) {
      return response.status(409).json({
        error: 'Cannot purge a client with an active subscription. Cancel and refund first.'
      });
    }

    // Hard delete: remove from every related collection.
    const relatedCollections = [
      'client_profiles', 'bookings', 'meal_logs', 'workout_logs',
      'progress_entries', 'messages', 'message_attachments',
      'message_reactions', 'consent_records'
    ];
    const db = getFirestore();
    const batchGroups = []; // chunked batches (Firestore max 500 writes/batch)
    let batch = db.batch();
    let writes = 0;

    batch.delete(userRef); writes++;

    for (const coll of relatedCollections) {
      const snap = await getCollection(coll).where('user_id', '==', userId).limit(500).get();
      snap.forEach((doc) => {
        batch.delete(doc.ref); writes++;
        if (writes >= 450) { batchGroups.push(batch); batch = db.batch(); writes = 0; }
      });
    }
    batchGroups.push(batch);
    await Promise.all(batchGroups.map((b) => b.commit()));

    await writeAuditLog(request, {
      action: 'client.purge',
      target_type: 'client',
      target_ids: userId,
      reason,
      metadata: { related_collections: relatedCollections }
    });

    return response.json({ deleted: true, soft: false, purged: true, user_id: userId });
  }

  // Soft delete — flag and keep everything.
  const stamp = new Date();
  const expiresAt = new Date(stamp.getTime() + SOFT_DELETE_RETENTION_DAYS * 24 * 60 * 60 * 1000);
  await userRef.set({
    deleted_at: stamp,
    deleted_by: actorId(request),
    deletion_reason: reason || null,
    deletion_expires_at: expiresAt,
    updated_at: stamp
  }, { merge: true });

  await writeAuditLog(request, {
    action: 'client.delete',
    target_type: 'client',
    target_ids: userId,
    reason: reason || null,
    metadata: { retention_days: SOFT_DELETE_RETENTION_DAYS }
  });

  response.json({
    deleted: true,
    soft: true,
    user_id: userId,
    restorable_until: expiresAt.toISOString()
  });
});

/**
 * DELETE /admin/clients/bulk
 *   body: { ids: number[], reason?: string, purge?: boolean }
 * Soft-deletes (or purges) many clients at once. Returns a
 * per-id result array so the UI can show partial successes.
 */
router.delete('/clients/bulk', async (request, response) => {
  const rawIds = Array.isArray(request.body.ids) ? request.body.ids : [];
  const ids = rawIds.map(Number).filter((n) => Number.isInteger(n) && n > 0);
  if (!ids.length) {
    return response.status(400).json({ error: 'No client ids supplied' });
  }
  if (ids.length > 500) {
    return response.status(400).json({ error: 'Cannot delete more than 500 clients at once' });
  }
  const reason = typeof request.body.reason === 'string' ? request.body.reason.trim() : '';
  const purge = request.body.purge === true || request.body.purge === 'true';

  const results = [];
  const adminId = actorId(request);

  for (const userId of ids) {
    try {
      const userRef = getDocument('users', userId);
      const userSnap = await userRef.get();
      if (!userSnap.exists || userSnap.get('role') !== 'client') {
        results.push({ id: userId, ok: false, error: 'not found' });
        continue;
      }
      if (purge) {
        if (!reason) { results.push({ id: userId, ok: false, error: 'reason required for purge' }); continue; }
        const subs = await listDocuments('subscriptions', {
          filters: [['user_id', '==', userId], ['status', 'in', ['active', 'trialing']]],
          limit: 10
        });
        if (subs.length) { results.push({ id: userId, ok: false, error: 'active subscription' }); continue; }
        const db = getFirestore();
        let batch = db.batch();
        let writes = 0;
        batch.delete(userRef); writes++;
        for (const coll of ['client_profiles','bookings','meal_logs','workout_logs','progress_entries','messages','message_attachments','message_reactions','consent_records']) {
          const snap = await getCollection(coll).where('user_id', '==', userId).limit(500).get();
          snap.forEach((doc) => {
            batch.delete(doc.ref); writes++;
            if (writes >= 450) { batch.commit(); batch = db.batch(); writes = 0; }
          });
        }
        await batch.commit();
        results.push({ id: userId, ok: true, purged: true });
      } else {
        const stamp = new Date();
        const expiresAt = new Date(stamp.getTime() + SOFT_DELETE_RETENTION_DAYS * 24 * 60 * 60 * 1000);
        await userRef.set({
          deleted_at: stamp, deleted_by: adminId, deletion_reason: reason || null,
          deletion_expires_at: expiresAt, updated_at: stamp
        }, { merge: true });
        results.push({ id: userId, ok: true, soft: true, restorable_until: expiresAt.toISOString() });
      }
    } catch (err) {
      results.push({ id: userId, ok: false, error: err.message || 'failed' });
    }
  }

  await writeAuditLog(request, {
    action: purge ? 'client.bulk_purge' : 'client.bulk_delete',
    target_type: 'client',
    target_ids: ids,
    reason: reason || null,
    metadata: {
      requested: ids.length,
      succeeded: results.filter((r) => r.ok).length,
      failed: results.filter((r) => !r.ok).length,
      results
    }
  });

  response.json({
    requested: ids.length,
    deleted: results.filter((r) => r.ok).length,
    failed: results.filter((r) => !r.ok).length,
    results
  });
});

/**
 * POST /admin/clients/:id/restore
 * Undoes a soft delete as long as it is within the retention
 * window. Clears the `deleted_at` / `deleted_by` / reason /
 * expiry fields.
 */
router.post('/clients/:id/restore', async (request, response) => {
  if (!isNumericId(request.params.id)) {
    return response.status(400).json({ error: 'Client id is invalid' });
  }
  const userId = Number(request.params.id);
  const userRef = getDocument('users', userId);
  const userSnap = await userRef.get();
  if (!userSnap.exists || userSnap.get('role') !== 'client') {
    return response.status(404).json({ error: 'Client not found' });
  }
  if (!userSnap.get('deleted_at')) {
    return response.status(409).json({ error: 'Client is not deleted' });
  }
  const expiresAt = userSnap.get('deletion_expires_at');
  if (expiresAt && parseToDate(expiresAt).getTime() < Date.now()) {
    return response.status(410).json({ error: 'Restoration window has expired; client must be re-created' });
  }

  await userRef.set({
    deleted_at: null,
    deleted_by: null,
    deletion_reason: null,
    deletion_expires_at: null,
    restored_at: new Date(),
    restored_by: actorId(request),
    updated_at: new Date()
  }, { merge: true });

  await writeAuditLog(request, {
    action: 'client.restore',
    target_type: 'client',
    target_ids: userId
  });

  response.json({ restored: true, user_id: userId });
});

function parseToDate(v) {
  if (!v) return new Date(0);
  if (v instanceof Date) return v;
  if (typeof v.toDate === 'function') return v.toDate();
  if (typeof v._seconds === 'number') return new Date(v._seconds * 1000);
  return new Date(v);
}

/**
 * GET /admin/clients/deleted
 * Lists soft-deleted clients (with their expiry) for an
 * "Undo / Trash" view in the UI.
 */
router.get('/clients/deleted', async (_request, response) => {
  const users = await listDocuments('users', {
    filters: [['role', '==', 'client']],
    orderBy: [['created_at', 'desc']],
    limit: 1000
  });
  const deleted = users
    .filter((u) => u.deleted_at)
    .map((u) => ({
      id: u.id,
      name: u.full_name || u.name || `Client #${u.id}`,
      email: u.email || '',
      deleted_at: normalizeTimestamps({ deleted_at: u.deleted_at }).deleted_at,
      restorable_until: normalizeTimestamps({ restorable_until: u.deletion_expires_at }).restorable_until,
      reason: u.deletion_reason || null
    }));
  response.json({ deleted, total: deleted.length });
});

/* ═══════════════════════════════════════════════════════
   AUDIT LOG READ
   GET /admin/audit-log?action=&target_type=&from=&to=&limit=
   ═══════════════════════════════════════════════════════ */
router.get('/audit-log', async (request, response) => {
  const limit = Math.min(Number(request.query.limit) || 200, 1000);
  const filters = [];
  if (request.query.action) filters.push(['action', '==', String(request.query.action)]);
  if (request.query.target_type) filters.push(['target_type', '==', String(request.query.target_type)]);
  const opts = { orderBy: [['created_at', 'desc']], limit };
  if (filters.length) opts.filters = filters;
  const rows = await listDocuments('audit_logs', opts);
  response.json({ audit: normalizeArray(rows), total: rows.length });
});

/* ═══════════════════════════════════════════════════════
   CONSENT TRACKING — per channel. Bulk send refuses clients
   without opted-in consent for the chosen channel.
   ═══════════════════════════════════════════════════════ */

/**
 * GET /admin/consent/:userId
 * Returns the latest consent record per channel.
 */
router.get('/consent/:userId', async (request, response) => {
  if (!isNumericId(request.params.userId)) {
    return response.status(400).json({ error: 'User id is invalid' });
  }
  const userId = Number(request.params.userId);
  const records = await listDocuments('consent_records', {
    filters: [['user_id', '==', userId]],
    orderBy: [['created_at', 'desc']],
    limit: 50
  });
  // latest per channel
  const byChannel = {};
  records.forEach((r) => {
    if (!byChannel[r.channel] || new Date(r.created_at) > new Date(byChannel[r.channel].created_at)) {
      byChannel[r.channel] = r;
    }
  });
  response.json({ consent: normalizeArray(Object.values(byChannel)) });
});

/**
 * POST /admin/consent/:userId
 *   body: { channel: 'sms'|'email', status: 'opt_in'|'opt_out', source?: string, note?: string }
 * Creates a NEW consent record (append-only; never mutates an old one so the
 * history is preserved).
 */
router.post('/consent/:userId', async (request, response) => {
  if (!isNumericId(request.params.userId)) {
    return response.status(400).json({ error: 'User id is invalid' });
  }
  const userId = Number(request.params.userId);
  const channel = String(request.body.channel || '').trim();
  const status = String(request.body.status || '').trim();
  if (!['sms', 'email'].includes(channel)) {
    return response.status(400).json({ error: 'Channel must be sms or email' });
  }
  if (!['opt_in', 'opt_out'].includes(status)) {
    return response.status(400).json({ error: 'Status must be opt_in or opt_out' });
  }

  const id = await allocateId('consent_records');
  const stamp = new Date();
  const record = {
    id,
    user_id: userId,
    channel,
    status,
    source: typeof request.body.source === 'string' ? request.body.source.trim() : 'admin',
    note: typeof request.body.note === 'string' ? request.body.note.trim() : null,
    recorded_by: actorId(request),
    created_at: stamp,
    opted_in_at: status === 'opt_in' ? stamp : null,
    opted_out_at: status === 'opt_out' ? stamp : null
  };
  await getCollection('consent_records').doc(String(id)).create(record);

  await writeAuditLog(request, {
    action: 'consent.' + status,
    target_type: 'client',
    target_ids: userId,
    metadata: { channel, source: record.source }
  });

  response.status(201).json({ consent: normalizeTimestamps(record) });
});

/* ═══════════════════════════════════════════════════════
   MESSAGE TEMPLATES — reusable SMS/email bodies
   ═══════════════════════════════════════════════════════ */
router.get('/templates', async (request, response) => {
  const channel = String(request.query.channel || '').trim();
  const filters = [];
  if (channel) filters.push(['channel', '==', channel]);
  const opts = { orderBy: [['created_at', 'desc']], limit: 200 };
  if (filters.length) opts.filters = filters;
  const rows = await listDocuments('message_templates', opts);
  response.json({ templates: normalizeArray(rows), total: rows.length });
});

router.post('/templates', async (request, response) => {
  const name = typeof request.body.name === 'string' ? request.body.name.trim() : '';
  const channel = String(request.body.channel || '').trim();
  const subject = typeof request.body.subject === 'string' ? request.body.subject.trim() : '';
  const body = typeof request.body.body === 'string' ? request.body.body : '';
  if (!name || name.length > 120) return response.status(400).json({ error: 'Template name is invalid' });
  if (!['sms', 'email'].includes(channel)) return response.status(400).json({ error: 'Channel must be sms or email' });
  if (!body || body.length > 5000) return response.status(400).json({ error: 'Template body is invalid' });
  if (channel === 'email' && subject.length > 200) return response.status(400).json({ error: 'Subject is too long' });
  if (channel === 'sms' && body.length > 918) return response.status(400).json({ error: 'SMS body must be 918 characters or fewer' });

  const id = await allocateId('message_templates');
  const stamp = new Date();
  const tpl = {
    id, name, channel, subject, body,
    created_by: actorId(request),
    created_at: stamp, updated_at: stamp
  };
  await getCollection('message_templates').doc(String(id)).create(tpl);
  response.status(201).json({ template: normalizeTimestamps(tpl) });
});

router.put('/templates/:id', async (request, response) => {
  if (!isNumericId(request.params.id)) return response.status(400).json({ error: 'Template id is invalid' });
  const ref = getDocument('message_templates', request.params.id);
  const snap = await ref.get();
  if (!snap.exists) return response.status(404).json({ error: 'Template not found' });

  const updates = {};
  if (Object.hasOwn(request.body, 'name')) {
    const name = String(request.body.name || '').trim();
    if (!name || name.length > 120) return response.status(400).json({ error: 'Template name is invalid' });
    updates.name = name;
  }
  if (Object.hasOwn(request.body, 'subject')) {
    updates.subject = String(request.body.subject || '').trim();
  }
  if (Object.hasOwn(request.body, 'body')) {
    const body = String(request.body.body || '');
    if (!body || body.length > 5000) return response.status(400).json({ error: 'Template body is invalid' });
    updates.body = body;
  }
  if (!Object.keys(updates).length) return response.status(400).json({ error: 'No fields to update' });
  updates.updated_at = new Date();
  await ref.set(updates, { merge: true });
  const fresh = await ref.get();
  response.json({ template: normalizeTimestamps({ id: ref.id, ...fresh.data() }) });
});

router.delete('/templates/:id', async (request, response) => {
  if (!isNumericId(request.params.id)) return response.status(400).json({ error: 'Template id is invalid' });
  const ref = getDocument('message_templates', request.params.id);
  const snap = await ref.get();
  if (!snap.exists) return response.status(404).json({ error: 'Template not found' });
  await ref.delete();
  await writeAuditLog(request, {
    action: 'template.delete',
    target_type: 'template',
    target_ids: Number(request.params.id)
  });
  response.json({ deleted: true, id: Number(request.params.id) });
});

/* ═══════════════════════════════════════════════════════
   CAMPAIGNS — individual + bulk SMS/email sends
   ═══════════════════════════════════════════════════════ */

/**
 * POST /admin/campaigns
 *   body: {
 *     channel: 'sms' | 'email',
 *     recipient_ids: number[] | 'all_active',
 *     subject?: string,           // email only
 *     body: string,               // may contain {{placeholders}}
 *     template_id?: number,
 *     schedule_for?: string (ISO), // null/omit = send now
 *     test?: boolean              // if true, send ONLY to the admin's own address
 *   }
 *
 * Flow:
 *   1. Validate input.
 *   2. Resolve recipients. If 'all_active', expand to every
 *      non-deleted client.
 *   3. For each recipient, check consent. Skip opted-out
 *      clients and record them in `skipped`.
 *   4. Create a `comms_campaigns` doc, then a `comms_recipients`
 *      doc per recipient (status 'queued').
 *   5. If `test`, render and send to the admin only.
 *   6. If `schedule_for` is in the future, leave recipients as
 *      'queued' and return. (A worker — not included here —
 *      would poll due campaigns and dispatch them. See
 *      INTEGRATION.md "Scheduling worker".)
 *   7. Otherwise, dispatch each recipient synchronously
 *      through the provider adapter and update its status.
 */
router.post('/campaigns', async (request, response) => {
  const channel = String(request.body.channel || '').trim();
  const bodyText = typeof request.body.body === 'string' ? request.body.body : '';
  const subject = typeof request.body.subject === 'string' ? request.body.subject.trim() : '';
  const scheduleRaw = request.body.schedule_for;
  const isTest = request.body.test === true;
  const templateId = request.body.template_id ? Number(request.body.template_id) : null;

  if (!['sms', 'email'].includes(channel)) {
    return response.status(400).json({ error: 'Channel must be sms or email' });
  }
  if (!bodyText || bodyText.length > 5000) {
    return response.status(400).json({ error: 'Message body is required and must be under 5000 characters' });
  }
  if (channel === 'email' && (subject.length > 200)) {
    return response.status(400).json({ error: 'Email subject is too long' });
  }
  if (channel === 'sms' && bodyText.length > 918) {
    return response.status(400).json({ error: 'SMS body must be 918 characters or fewer (3 segments)' });
  }

  // Resolve recipients.
  let recipientIds = [];
  if (isTest) {
    // send to the admin themselves
    const adminSnap = await getDocument('users', actorId(request)).get();
    if (!adminSnap.exists) return response.status(400).json({ error: 'Test send could not resolve your admin account' });
    recipientIds = [actorId(request)];
  } else if (request.body.recipient_ids === 'all_active') {
    const all = await listDocuments('users', {
      filters: [['role', '==', 'client']],
      orderBy: [['created_at', 'desc']],
      limit: 5000
    });
    recipientIds = all.filter((u) => !u.deleted_at).map((u) => u.id);
  } else if (Array.isArray(request.body.recipient_ids)) {
    recipientIds = request.body.recipient_ids.map(Number).filter((n) => Number.isInteger(n) && n > 0);
  }
  if (!recipientIds.length) {
    return response.status(400).json({ error: 'No recipients selected' });
  }
  if (recipientIds.length > 1000 && !isTest) {
    return response.status(400).json({ error: 'A single campaign cannot exceed 1000 recipients; split into batches' });
  }

  // Schedule validation.
  let scheduledFor = null;
  if (scheduleRaw && !isTest) {
    scheduledFor = new Date(scheduleRaw);
    if (Number.isNaN(scheduledFor.getTime())) {
      return response.status(400).json({ error: 'schedule_for must be an ISO date string' });
    }
    if (scheduledFor.getTime() < Date.now() - 60_000) {
      return response.status(400).json({ error: 'schedule_for must be in the future' });
    }
  }

  // Load all recipient user + profile docs in parallel.
  const userSnaps = await Promise.all(recipientIds.map((id) => getDocument('users', id).get()));
  const profileSnaps = await Promise.all(recipientIds.map((id) => getDocument('client_profiles', id).get()));
  // Consent lookup (latest per channel per user).
  const consentSnaps = await Promise.all(recipientIds.map((id) =>
    getCollection('consent_records').where('user_id', '==', id).where('channel', '==', channel).orderBy('created_at', 'desc').limit(1).get()
  ));

  const campaignId = await allocateId('comms_campaigns');
  const stamp = new Date();
  await getCollection('comms_campaigns').doc(String(campaignId)).create({
    id: campaignId,
    channel,
    subject: channel === 'email' ? subject : null,
    body: bodyText,
    template_id: templateId,
    recipient_count: recipientIds.length,
    status: scheduledFor ? 'scheduled' : 'sending',
    test: !!isTest,
    scheduled_for: scheduledFor,
    created_by: actorId(request),
    created_at: stamp,
    updated_at: stamp
  });

  // Per-recipient rows.
  const recipients = [];
  const skipped = [];
  for (let i = 0; i < recipientIds.length; i++) {
    const userSnap = userSnaps[i];
    const profileSnap = profileSnaps[i];
    const consentSnap = consentSnaps[i];
    if (!userSnap.exists || userSnap.get('role') !== 'client') {
      skipped.push({ user_id: recipientIds[i], reason: 'not a client' });
      continue;
    }
    if (userSnap.get('deleted_at')) {
      skipped.push({ user_id: recipientIds[i], reason: 'deleted' });
      continue;
    }

    const user = userSnap.data();
    const profile = profileSnap.exists ? profileSnap.data() : {};
    const client = {
      id: user.id,
      name: (profile.full_name || profile.name || user.full_name || user.name || '').toString(),
      email: user.email || '',
      phone: profile.phone || user.phone || ''
    };

    // Consent gate (skip for test sends to the admin).
    const hasOptIn = isTest || (consentSnap.size > 0 && consentSnap.docs[0].get('status') === 'opt_in');
    if (!hasOptIn) {
      skipped.push({ user_id: recipientIds[i], reason: 'no opt-in for ' + channel });
      continue;
    }
    if (channel === 'sms' && !client.phone) {
      skipped.push({ user_id: recipientIds[i], reason: 'no phone number' });
      continue;
    }
    if (channel === 'email' && !client.email) {
      skipped.push({ user_id: recipientIds[i], reason: 'no email address' });
      continue;
    }

    const ctx = templateContextFor({ ...client, membership_plan: profile.goal || '' });
    const renderedBody = renderTemplate(bodyText, ctx);
    const renderedSubject = channel === 'email' ? renderTemplate(subject, ctx) : null;

    const recipientId = await allocateId('comms_recipients');
    const recipientRow = {
      id: recipientId,
      campaign_id: campaignId,
      user_id: user.id,
      channel,
      to: channel === 'sms' ? client.phone : client.email,
      subject: renderedSubject,
      body: renderedBody,
      status: 'queued',
      queued_at: stamp,
      created_at: stamp,
      updated_at: stamp
    };
    await getCollection('comms_recipients').doc(String(recipientId)).create(recipientRow);
    recipients.push({ id: recipientId, user_id: user.id, to: recipientRow.to, row: recipientRow });
  }

  // Synchronous dispatch only if not scheduled and not a future send.
  if (!scheduledFor) {
    const dispatchResults = { sent: 0, failed: 0, skipped: skipped.length };
    await Promise.all(recipients.map(async (r) => {
      try {
        if (channel === 'sms') {
          await smsProvider.send({ to: r.to, body: r.row.body });
        } else {
          await emailProvider.send({ to: r.to, subject: r.row.subject, body: r.row.body });
        }
        await getDocument('comms_recipients', r.id).set({
          status: 'sent', sent_at: new Date(), updated_at: new Date()
        }, { merge: true });
        dispatchResults.sent++;
      } catch (err) {
        await getDocument('comms_recipients', r.id).set({
          status: 'failed', failed_at: new Date(),
          error: (err && err.message) || 'dispatch failed',
          updated_at: new Date()
        }, { merge: true });
        dispatchResults.failed++;
        await logCommEvent(campaignId, r.user_id, r.id, 'delivery_failed', { error: err.message });
      }
    }));
    await getDocument('comms_campaigns', campaignId).set({
      status: 'completed',
      completed_at: new Date(),
      sent: dispatchResults.sent,
      failed: dispatchResults.failed,
      skipped: dispatchResults.skipped,
      updated_at: new Date()
    }, { merge: true });

    await writeAuditLog(request, {
      action: 'campaign.send',
      target_type: 'campaign',
      target_ids: campaignId,
      metadata: { channel, ...dispatchResults, test: !!isTest }
    });
    return response.status(201).json({
      campaign: normalizeTimestamps(await fetchCampaign(campaignId)),
      summary: dispatchResults,
      skipped
    });
  }

  // Scheduled: leave as 'scheduled'; a worker dispatches later.
  await writeAuditLog(request, {
    action: 'campaign.schedule',
    target_type: 'campaign',
    target_ids: campaignId,
    metadata: { channel, scheduled_for: scheduledFor.toISOString(), recipient_count: recipients.length }
  });
  response.status(201).json({
    campaign: normalizeTimestamps(await fetchCampaign(campaignId)),
    scheduled: true,
    recipients_queued: recipients.length,
    skipped
  });
});

async function fetchCampaign(campaignId) {
  const snap = await getDocument('comms_campaigns', campaignId).get();
  return snap.exists ? { id: snap.id, ...snap.data() } : null;
}

/**
 * GET /admin/campaigns?status=&channel=&limit=
 * Lists campaigns with their per-recipient roll-up.
 */
router.get('/campaigns', async (request, response) => {
  const limit = Math.min(Number(request.query.limit) || 100, 500);
  const filters = [];
  if (request.query.status) filters.push(['status', '==', String(request.query.status)]);
  if (request.query.channel) filters.push(['channel', '==', String(request.query.channel)]);
  const opts = { orderBy: [['created_at', 'desc']], limit };
  if (filters.length) opts.filters = filters;
  const rows = await listDocuments('comms_campaigns', opts);
  response.json({ campaigns: normalizeArray(rows), total: rows.length });
});

/**
 * GET /admin/campaigns/:id
 * Full campaign detail with every per-recipient row.
 */
router.get('/campaigns/:id', async (request, response) => {
  if (!isNumericId(request.params.id)) return response.status(400).json({ error: 'Campaign id is invalid' });
  const campaignId = Number(request.params.id);
  const cSnap = await getDocument('comms_campaigns', campaignId).get();
  if (!cSnap.exists) return response.status(404).json({ error: 'Campaign not found' });
  const recipients = await listDocuments('comms_recipients', {
    filters: [['campaign_id', '==', campaignId]],
    orderBy: [['created_at', 'asc']],
    limit: 1000
  });
  response.json({
    campaign: normalizeTimestamps({ id: cSnap.id, ...cSnap.data() }),
    recipients: normalizeArray(recipients)
  });
});

/**
 * POST /admin/campaigns/:id/retry
 * Re-dispatch every recipient in 'failed' status.
 */
router.post('/campaigns/:id/retry', async (request, response) => {
  if (!isNumericId(request.params.id)) return response.status(400).json({ error: 'Campaign id is invalid' });
  const campaignId = Number(request.params.id);
  const cSnap = await getDocument('comms_campaigns', campaignId).get();
  if (!cSnap.exists) return response.status(404).json({ error: 'Campaign not found' });

  const failed = await listDocuments('comms_recipients', {
    filters: [['campaign_id', '==', campaignId], ['status', '==', 'failed']],
    limit: 1000
  });
  let retried = 0, ok = 0, fail = 0;
  for (const r of failed) {
    retried++;
    try {
      if (r.channel === 'sms') await smsProvider.send({ to: r.to, body: r.body });
      else await emailProvider.send({ to: r.to, subject: r.subject, body: r.body });
      await getDocument('comms_recipients', r.id).set({
        status: 'sent', sent_at: new Date(), updated_at: new Date(), error: null
      }, { merge: true });
      ok++;
    } catch (err) {
      await getDocument('comms_recipients', r.id).set({
        error: (err && err.message) || 'retry failed', updated_at: new Date()
      }, { merge: true });
      fail++;
    }
  }
  await writeAuditLog(request, {
    action: 'campaign.retry',
    target_type: 'campaign',
    target_ids: campaignId,
    metadata: { retried, ok, fail }
  });
  response.json({ retried, ok, fail });
});

/**
 * POST /admin/campaigns/:id/cancel
 * Cancels a SCHEDULED campaign. Already-sent recipients are
 * not recalled (providers don't support that) but no further
 * dispatches happen.
 */
router.post('/campaigns/:id/cancel', async (request, response) => {
  if (!isNumericId(request.params.id)) return response.status(400).json({ error: 'Campaign id is invalid' });
  const campaignId = Number(request.params.id);
  const ref = getDocument('comms_campaigns', campaignId);
  const snap = await ref.get();
  if (!snap.exists) return response.status(404).json({ error: 'Campaign not found' });
  if (snap.get('status') !== 'scheduled') {
    return response.status(409).json({ error: 'Only scheduled campaigns can be cancelled' });
  }
  await ref.set({ status: 'cancelled', updated_at: new Date() }, { merge: true });
  await writeAuditLog(request, { action: 'campaign.cancel', target_type: 'campaign', target_ids: campaignId });
  response.json({ cancelled: true, id: campaignId });
});

/* ═══════════════════════════════════════════════════════
   DELIVERY RECEIPT WEBHOOK
   POST /admin/comms/webhook
   No auth (called by provider). Verifies a shared secret in
   the X-Comms-Webhook-Secret header against
   COMMS_WEBHOOK_SECRET in env. Idempotent.
   ═══════════════════════════════════════════════════════ */
router.post('/comms/webhook', async (request, response) => {
  const expected = process.env.COMMS_WEBHOOK_SECRET;
  if (!expected) return response.status(503).json({ error: 'Webhook not configured' });
  const got = request.headers['x-comms-webhook-secret'];
  if (!got || !crypto.timingSafeEqual(Buffer.from(String(got)), Buffer.from(expected))) {
    return response.status(401).json({ error: 'Unauthorized' });
  }
  const payload = request.body || {};
  const recipientId = Number(payload.recipient_id);
  const status = String(payload.status || '').toLowerCase(); // sent|delivered|failed|bounced
  if (!isNumericId(recipientId) || !['sent', 'delivered', 'failed', 'bounced'].includes(status)) {
    return response.status(400).json({ error: 'Invalid webhook payload' });
  }
  const ref = getDocument('comms_recipients', recipientId);
  const snap = await ref.get();
  if (!snap.exists) return response.status(404).json({ error: 'Recipient not found' });

  const field = { sent: 'sent_at', delivered: 'delivered_at', failed: 'failed_at', bounced: 'bounced_at' }[status];
  await ref.set({
    status,
    [field]: new Date(),
    provider_message_id: payload.provider_message_id || snap.get('provider_message_id') || null,
    error: status === 'failed' || status === 'bounced' ? (payload.error || null) : null,
    updated_at: new Date()
  }, { merge: true });
  await logCommEvent(snap.get('campaign_id'), snap.get('user_id'), recipientId, 'status_' + status, payload);
  response.json({ ok: true });
});

async function logCommEvent(campaignId, userId, recipientId, type, metadata) {
  const id = await allocateId('comms_events');
  await getCollection('comms_events').doc(String(id)).create({
    id, campaign_id: campaignId, user_id: userId, recipient_id: recipientId,
    type, metadata: metadata || {}, created_at: new Date()
  });
}

module.exports = router;