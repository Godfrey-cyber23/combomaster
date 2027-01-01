const bcrypt = require('bcryptjs');
const { getAuth } = require('../firestore');

async function verifyAccountDeletionIdentity(user, body, {
  nowSeconds = Math.floor(Date.now() / 1000),
  verifyFirebaseToken
} = {}) {
  if (user.firebase_uid) {
    const token = body?.firebase_id_token;
    if (typeof token !== 'string' || token.length > 20000) return false;
    const auth = verifyFirebaseToken ? null : getAuth();
    const verify = verifyFirebaseToken || auth.verifyIdToken.bind(auth);
    let decoded;
    try {
      decoded = await verify(token, true);
    } catch (_error) {
      return false;
    }
    const authTime = Number(decoded.auth_time);
    return decoded.uid === user.firebase_uid &&
      (typeof decoded.email !== 'string' || decoded.email.toLowerCase() === String(user.email || '').toLowerCase()) &&
      Number.isFinite(authTime) &&
      authTime <= nowSeconds + 30 &&
      nowSeconds - authTime <= 300;
  }
  if (user.password_hash) {
    const password = typeof body?.password === 'string' ? body.password : '';
    return password.length > 0 && Buffer.byteLength(password, 'utf8') <= 72 &&
      bcrypt.compare(password, user.password_hash);
  }
  return false;
}

module.exports = { verifyAccountDeletionIdentity };
