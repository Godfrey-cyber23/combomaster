const express = require('express');
const cookieParser = require('cookie-parser');
const multer = require('multer');
const path = require('node:path');
const crypto = require('node:crypto');
const { getFirestore } = require('./firestore');
const config = require('./config');
const authRoutes = require('./routes/auth');
const clientRoutes = require('./routes/client');
const adminRoutes = require('./routes/admin');
const contentRoutes = require('./routes/content');
const paymentRoutes = require('./routes/payments');
const subscriptionRoutes = require('./routes/subscriptions');
const publicRoutes = require('./routes/public');
const adminCommsRoutes = require('./routes/admin-comms');
const adminOpsRoutes = require('./routes/admin-ops');

const app = express();
const publicDirectory = path.resolve(__dirname, '../../frontend/public');

/* ═══════════════════════════════════════════════════════
   TRUST PROXY — required for Render/Heroku/any reverse proxy
   so that `secure` cookies and req.ip behave correctly
   ═══════════════════════════════════════════════════════ */
if (config.nodeEnv === 'production') {
  app.set('trust proxy', 1);
}

app.disable('x-powered-by');

/* ═══════════════════════════════════════════════════════
   SECURITY HEADERS
   ═══════════════════════════════════════════════════════ */
app.use((request, response, next) => {
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  response.setHeader('X-Frame-Options', 'DENY');
  next();
});

/* ═══════════════════════════════════════════════════════
   CORS — allow configured frontend origins to call the API
   Reads FRONTEND_URL + FRONTEND_URLS from env (comma-separated).
   Empty list = same-origin only (fine for local dev or when
   the frontend is served from the same Render service).
   ═══════════════════════════════════════════════════════ */
const allowedOrigins = new Set(
  [
    config.frontendUrl,
    ...(config.frontendUrls || []),
    // Local dev — always allowed
    'http://localhost:3000',
    'http://localhost:5173',
    'http://127.0.0.1:3000',
    'http://127.0.0.1:5173',
  ]
    .filter(Boolean)
    .map(s => String(s).replace(/\/+$/, ''))
);

app.use((request, response, next) => {
  const origin = request.headers.origin;
  if (origin && allowedOrigins.has(origin)) {
    response.setHeader('Access-Control-Allow-Origin', origin);
    response.setHeader('Access-Control-Allow-Credentials', 'true');
    response.setHeader('Vary', 'Origin');
    response.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
    response.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With');
    response.setHeader('Access-Control-Max-Age', '86400');
  }
  if (request.method === 'OPTIONS') {
    return response.sendStatus(204);
  }
  next();
});

/* ═══════════════════════════════════════════════════════
   REQUEST ID — helps correlate logs and error responses
   ═══════════════════════════════════════════════════════ */
app.use((request, response, next) => {
  request.id = crypto.randomBytes(6).toString('hex');
  response.setHeader('X-Request-Id', request.id);
  next();
});

/* ═══════════════════════════════════════════════════════
   BODY PARSERS
   ═══════════════════════════════════════════════════════ */
app.use(express.json({ limit: '32kb' }));
app.use(express.urlencoded({ extended: true, limit: '32kb' }));
app.use(cookieParser());
app.use((request, response, next) => {
  if (request.body === undefined) {
    request.body = {};
  } else if (!request.body || typeof request.body !== 'object' || Array.isArray(request.body)) {
    return response.status(400).json({ error: 'Request body must be a JSON object' });
  }
  return next();
});

/* ═══════════════════════════════════════════════════════
   HEALTH — extended to expose config so you can verify
   env vars from the browser without shell access
   ═══════════════════════════════════════════════════════ */
app.get('/api/health', async (_request, response) => {
  try {
    await getFirestore().collection('_health').limit(1).get();
    const status = config.sessionConfigured ? 'ok' : 'unavailable';
    const body = {
      status,
      database: 'connected',
      authentication: config.sessionConfigured ? 'configured' : 'unconfigured',
      environment: config.nodeEnv || 'development',
      publicAppUrl: config.publicAppUrl || null,
      allowedOrigins: [...allowedOrigins],
    };
    response.status(config.sessionConfigured ? 200 : 503).json(body);
  } catch (error) {
    console.error('[health] Database check failed:', {
  code: error.code,
  message: error.message,
  cause: error.cause?.message,
  causeCode: error.cause?.code
});
    response.status(503).json({
      status: 'unavailable',
      database: 'disconnected',
      authentication: config.sessionConfigured ? 'configured' : 'unconfigured',
      environment: config.nodeEnv || 'development',
      publicAppUrl: config.publicAppUrl || null,
      allowedOrigins: [...allowedOrigins],
    });
  }
});

/* ═══════════════════════════════════════════════════════
   API ROUTES
   ═══════════════════════════════════════════════════════ */
app.use('/api/auth', authRoutes);
app.use('/api/client', clientRoutes);
app.use('/api/payments', paymentRoutes);
app.use('/api/subscriptions', subscriptionRoutes);
app.use('/api/public', publicRoutes);  
app.use('/api', contentRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/admin', adminCommsRoutes);
app.use('/api/admin', adminOpsRoutes);


/* ═══════════════════════════════════════════════════════
   STATIC FILES (frontend served from this same service)
   ═══════════════════════════════════════════════════════ */
app.use(express.static(publicDirectory, {
  // Don't cache HTML (so deploys take effect immediately),
  // but DO cache hashed assets (js/css/images) for speed.
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.html')) {
      res.setHeader('Cache-Control', 'no-cache, must-revalidate');
    } else {
      res.setHeader('Cache-Control', 'public, max-age=604800'); // 7 days
    }
  },
}));

/* ═══════════════════════════════════════════════════════
   API 404 — must come AFTER all /api routes but BEFORE
   the SPA fallback, or unmatched /api/* would return HTML
   ═══════════════════════════════════════════════════════ */
app.use('/api', (request, response) => {
  response.status(404).json({
    error: 'API route not found',
    method: request.method,
    path: request.originalUrl,
    requestId: request.id,
  });
});

/* ═══════════════════════════════════════════════════════
   SPA FALLBACK — every other GET returns index.html so the
   frontend can handle client-side routing
   ═══════════════════════════════════════════════════════ */
app.get('{*splat}', (request, response) => {
  if (/\.[a-z0-9]+$/i.test(request.path)) {
    return response.status(404).type('text/plain').send('Not found');
  }
  response.sendFile(path.join(publicDirectory, 'index.html'));
});

/* ═══════════════════════════════════════════════════════
   GLOBAL ERROR HANDLER
   ═══════════════════════════════════════════════════════ */
app.use((error, request, response, _next) => {
  if (error instanceof multer.MulterError) {
    const status = error.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
    return response.status(status).json({
      error: status === 413 ? 'The file exceeds the size limit for this upload.' : 'File upload is invalid',
    });
  }

  console.error('[api] Request failed:', {
    requestId: request.id,
    method: request.method,
    path: request.originalUrl,
    code: error.code,
    message: error.message,
    stack: config.nodeEnv === 'production' ? undefined : error.stack,
  });

  if (response.headersSent) return;

  if (error.type === 'entity.parse.failed') {
    return response.status(400).json({ error: 'Request body must contain valid JSON' });
  }
  if (['UPLOAD_VALIDATION_FAILED', 'CLOUDINARY_NOT_CONFIGURED', 'CLOUDINARY_UPLOAD_FAILED', 'CLOUDINARY_DELETE_FAILED'].includes(error.code)) {
    return response.status(error.status || 500).json({ error: error.message });
  }

  return response.status(500).json({
    error: 'An unexpected server error occurred',
    requestId: request.id,
  });
});

module.exports = app;
