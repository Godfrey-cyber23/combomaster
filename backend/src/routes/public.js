// backend/src/routes/public.js
const express = require('express');
const router = express.Router();
const { listDocuments } = require('../firestore');

/* GET /api/public/plans?type=meal|workout */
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
      if (String(e.code) === '5' || /NOT_FOUND/i.test(String(e.message))) {
        return res.json({ plans: [], total: 0 });
      }
      throw e;
    }

    let out = (plans || []).filter(p => p && p.is_active !== false);
    if (type === 'meal' || type === 'workout') {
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

module.exports = router;