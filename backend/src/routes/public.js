// backend/src/routes/public.js
const express = require('express');
const router = express.Router();
const { listDocuments, getDocument, getFirestore } = require('../firestore');


/* GET /api/public/plans?type=meal|workout|service */
router.get('/plans', async (req, res) => {
  try {
    const type = String(req.query.type || '').trim();

    let plans;
    try {
      plans = await listDocuments('plans', {
        orderBy: [['sort_order', 'asc']],
        limit: 200
      });
    } catch (e) {
      if (e.code === 5 || /NOT_FOUND/i.test(String(e.message))) {
        return res.json({ plans: [], total: 0 });
      }
      throw e;
    }

    let out = (plans || []).filter(p => p && p.is_active === true);
    if (type === 'meal' || type === 'workout' || type === 'service') {
      out = out.filter(p => p.type === type);
    }

    out.sort((a, b) =>
      (Number(a.sort_order) || 0) - (Number(b.sort_order) || 0) ||
      String(a.name || '').localeCompare(String(b.name || ''))
    );

    res.setHeader('Cache-Control', 'public, max-age=60');
    res.json({ plans: out, total: out.length });
  } catch (err) {
    console.error('[GET /api/public/plans]', err);
    res.status(500).json({ error: 'Could not load plans', plans: [] });
  }
});

/* POST /api/public/plans/:id/like  { action: 'like' | 'unlike' } */
router.post('/plans/:id/like', async (req, res) => {
  const id = Number(req.params.id);
  const action = String(req.body?.action || '').trim();

  if (!id) return res.status(400).json({ error: 'Invalid plan id' });
  if (action !== 'like' && action !== 'unlike') {
    return res.status(400).json({ error: 'action must be "like" or "unlike"' });
  }

  const ref = getDocument('plans', id);
  const db = getFirestore();

  try {
    const likes = await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) throw Object.assign(new Error('Plan not found'), { status: 404 });

      // Drafts must not accrue likes from the public route
      if (snap.get('is_active') !== true) {
        throw Object.assign(new Error('Plan not found'), { status: 404 });
      }

      const current = Number(snap.get('likes')) || 0;
      const next = Math.max(0, current + (action === 'like' ? 1 : -1));

      tx.update(ref, { likes: next, updated_at: new Date() });
      return next;
    });

    res.json({ id, likes, action });
  } catch (err) {
    const status = err.status || 500;
    if (status === 500) console.error('[POST /api/public/plans/:id/like]', err);
    res.status(status).json({ error: err.message || 'Could not update like' });
  }
});

module.exports = router;