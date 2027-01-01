const path = require('node:path');
require('dotenv').config({ path: path.resolve(__dirname, '../../.env') });

/* ── Helper: normalize an absolute URL and drop trailing slash ── */
function normalizeUrl(value) {
  if (!value || typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed) return '';
  try {
    const u = new URL(trimmed);
    return u.origin; // strips path/query/hash, keeps protocol+host+port
  } catch {
    return '';
  }
}

/* ── Helper: split comma-separated URL list, normalize each ── */
function parseUrlList(value) {
  if (!value || typeof value !== 'string') return [];
  return value
    .split(',')
    .map(v => normalizeUrl(v))
    .filter(Boolean);
}

const publicAppUrl = normalizeUrl(process.env.PUBLIC_APP_URL || '');
const frontendUrl = normalizeUrl(process.env.FRONTEND_URL || '');
const frontendUrls = parseUrlList(process.env.FRONTEND_URLS || '');

module.exports = {
  port: Number(process.env.PORT) || 3000,
  nodeEnv: process.env.NODE_ENV || 'development',

  jwtSecret: process.env.JWT_SECRET,
  sessionConfigured: Boolean(
    process.env.JWT_SECRET &&
    process.env.JWT_SECRET.length >= 32 &&
    !/replace-with|change-me/i.test(process.env.JWT_SECRET)
  ),
  // Brevo email API
brevoApiKey: process.env.BREVO_API_KEY || '',
brevoSenderEmail: process.env.BREVO_SENDER_EMAIL || '',
brevoSenderName: process.env.BREVO_SENDER_NAME || 'ComboMaster',
  sessionLifetime: Number(process.env.SESSION_LIFETIME) || 3600,
  sessionName: process.env.SESSION_NAME || 'combomaster_session',

  firebaseProjectId: process.env.FIREBASE_PROJECT_ID || '',
  firebaseDatabaseId: process.env.FIREBASE_DATABASE_ID || 'default',
  firebaseServiceAccountPath: process.env.FIREBASE_SERVICE_ACCOUNT_PATH
    ? path.resolve(__dirname, '../..', process.env.FIREBASE_SERVICE_ACCOUNT_PATH)
    : '',

  publicAppUrl,

  // ── CORS + frontend ─────────────────────────────────────
  // frontendUrl: single origin (used for CORS allow-list)
  // frontendUrls: multiple origins (comma-separated env var)
  frontendUrl,
  frontendUrls,

  flutterwaveSecretKey: process.env.FLUTTERWAVE_SECRET_KEY || '',
  flutterwaveWebhookSecretHash: process.env.FLUTTERWAVE_WEBHOOK_SECRET_HASH || '',

  cloudinaryCloudName: process.env.CLOUDINARY_CLOUD_NAME || '',
  cloudinaryApiKey: process.env.CLOUDINARY_API_KEY || '',
  cloudinaryApiSecret: process.env.CLOUDINARY_API_SECRET || '',
  uploadDirectory: path.resolve(__dirname, '../../storage/uploads'),
};
