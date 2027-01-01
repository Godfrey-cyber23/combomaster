const express = require('express');
const bcrypt = require('bcryptjs');
const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');
const { sendPasswordResetEmail } = require('../services/email');
const { allocateId, getAuth, getDocument, getFirestore, listDocuments } = require('../firestore');
const config = require('../config');
const { requireAuth, requireRole } = require('../middleware/auth');
const { runAccountDeletion } = require('../services/account-deletion');
const { verifyAccountDeletionIdentity } = require('../services/account-deletion-auth');
const {
  accountDeletionBlocker,
  evaluateAccountDeletionRequirements
} = require('../services/account-deletion-policy');
const { notifyAdminsSafely, notifyUserSafely } = require('../services/notifications');

const router = express.Router();
const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PASSWORD_MIN = 8;
const PASSWORD_MAX_BYTES = 72; // bcrypt limit
const PRIVACY_POLICY_VERSION = '2027-01-01';
const TERMS_VERSION = '2027-01-01';

function normalizeName(value) {
  if (typeof value !== 'string') return '';

  return value
    .trim()
    .replace(/\s+/g, ' ');
}

function isValidPassword(password) {
  return typeof password === 'string'
    && password.length >= PASSWORD_MIN
    && Buffer.byteLength(password, 'utf8') <= PASSWORD_MAX_BYTES;
}

function publicUser(user) {
  return { id: user.id, name: user.name, email: user.email, role: user.role };
}

function setSession(response, user) {
  const token = jwt.sign(
    { sub: String(user.id), role: user.role },
    config.jwtSecret,
    { expiresIn: config.sessionLifetime }
  );
  response.cookie(config.sessionName, token, {
    httpOnly: true,
    secure: config.nodeEnv === 'production',
    sameSite: 'strict',
    maxAge: config.sessionLifetime * 1000,
    path: '/'
  });
}

function clearSession(response) {
  response.clearCookie(config.sessionName, {
    httpOnly: true,
    secure: config.nodeEnv === 'production',
    sameSite: 'strict',
    path: '/'
  });
}

// ============================================================
// FORGOT PASSWORD / RESET PASSWORD
// ============================================================

// POST /api/auth/forgot-password
// Body: { email }
// Always returns 200 so we don't leak whether an email is registered.
router.post('/forgot-password', async (request, response, next) => {
  try {
    const email = typeof request.body.email === 'string'
      ? request.body.email.trim().toLowerCase()
      : '';

    if (!emailPattern.test(email) || email.length > 254) {
      return response.status(400).json({
        error: 'Enter a valid email address'
      });
    }

    // Look up the user via the same SHA256 email index used by /login.
    const emailHash = crypto
      .createHash('sha256')
      .update(email)
      .digest('hex');

    const emailSnapshot = await getDocument(
      '_user_emails',
      emailHash
    ).get();

    if (!emailSnapshot.exists) {
      // Don't reveal whether the account exists.
      return response.json({
        message: 'If that email exists, a reset link has been sent.'
      });
    }

    const userId = emailSnapshot.get('user_id');

    const token = crypto.randomBytes(32).toString('hex');

    const tokenHash = crypto
      .createHash('sha256')
      .update(token)
      .digest('hex');

    const expiresAt = Date.now() + 60 * 60 * 1000;

    // Store the hashed reset token in Firestore.
    await getDocument('_password_resets', tokenHash).set({
      user_id: userId,
      expires_at: expiresAt,
      created_at: new Date()
    });

    // Generate the reset link using the configured frontend URL.
    const frontendBase =
      config.publicAppUrl || 'http://localhost:3000';

    const resetUrl =
      `${frontendBase.replace(/\/+$/, '')}/resetpassword.html?token=${token}`;

    // Send the password reset email.
    try {
      const result = await sendPasswordResetEmail(email, resetUrl);

      console.log('[forgot-password] Reset email sent:', {
        messageId: result.messageId
      });

    } catch (mailError) {
      console.error(
        '[forgot-password] Email delivery failed:',
        mailError.message
      );

      // Remove the unused reset token if delivery fails.
      await getDocument('_password_resets', tokenHash)
        .delete()
        .catch(() => {});

      throw new Error('Password reset email could not be sent');
    }

    return response.json({
      message: 'If that email exists, a reset link has been sent.'
    });

  } catch (error) {
    return next(error);
  }
});
         

async function getAccountDeletionRequirements(userId, user) {
  const subscriptions = await listDocuments('subscriptions', {
    filters: [['user_id', '==', Number(userId)]],
    orderBy: [['created_at', 'desc']],
    limit: 100
  });
  let pendingPayment = false;
  const pendingPaymentId = user.subscription_pending_payment_id;
  if (typeof pendingPaymentId === 'string' && pendingPaymentId) {
    const payment = await getDocument('subscription_payments', pendingPaymentId).get();
    pendingPayment = payment.exists && payment.get('status') === 'pending';
  }
  return evaluateAccountDeletionRequirements(user, subscriptions, pendingPayment);
}

router.get('/account/deletion-requirements', requireAuth, requireRole('client'), async (request, response) => {
  const user = await getDocument('users', request.auth.sub).get();
  if (!user.exists) return response.status(404).json({ error: 'Account not found' });
  response.setHeader('Cache-Control', 'no-store');
  response.json(await getAccountDeletionRequirements(request.auth.sub, user.data()));
});

router.delete('/account', requireAuth, requireRole('client'), async (request, response, next) => {
  const userId = Number(request.auth.sub);
  const userRef = getDocument('users', userId);
  const userSnapshot = await userRef.get();
  if (!userSnapshot.exists) return response.status(404).json({ error: 'Account not found' });
  const user = userSnapshot.data();
  const confirmationEmail = typeof request.body?.confirm_email === 'string'
    ? request.body.confirm_email.trim().toLowerCase()
    : '';
  if (!confirmationEmail || confirmationEmail !== String(user.email || '').toLowerCase()) {
    return response.status(400).json({ error: 'Type your account email exactly to confirm deletion.' });
  }
  if (request.body?.confirm_text !== 'DELETE') {
    return response.status(400).json({
      code: 'confirmation_required',
      error: 'Type DELETE exactly to confirm permanent account deletion.'
    });
  }

  const requirements = await getAccountDeletionRequirements(userId, user);
  const blocker = accountDeletionBlocker(requirements);
  if (blocker) return response.status(409).json(blocker);
  if (request.body?.external_mandate_confirmation !== true) {
    return response.status(400).json({
      code: 'external_mandate_confirmation_required',
      error: 'Confirm that you have no separate recurring payment arrangement or have cancelled it with the provider.'
    });
  }

  if (!user.firebase_uid && !user.password_hash) {
    return response.status(403).json({ error: 'This account cannot be re-authenticated. Contact support.' });
  }
  if (!(await verifyAccountDeletionIdentity(user, request.body))) {
    return response.status(401).json({ error: 'Re-authentication failed. Verify your current credential and retry.' });
  }

  try {
    const latestRequirements = await getAccountDeletionRequirements(userId, user);
    const latestBlocker = accountDeletionBlocker(latestRequirements);
    if (latestBlocker) return response.status(409).json(latestBlocker);
    const result = await runAccountDeletion(userId, { requireBillingClearance: true });
    if (result.status === 'not_found') return response.status(404).json({ error: 'Account not found' });
    if (['active_subscription', 'pending_payment', 'provider_cancellation_required'].includes(result.status)) {
      const blocked = accountDeletionBlocker({
        active_subscription: result.status === 'active_subscription',
        pending_payment: result.status === 'pending_payment',
        provider_mandate_requires_manual_cancellation: result.status === 'provider_cancellation_required'
      });
      return response.status(409).json(blocked);
    }
    clearSession(response);
    if (result.status === 'completed') {
      return response.json({ status: 'completed', message: 'Your account has been deleted.' });
    }
    response.setHeader('Cache-Control', 'no-store');
    return response.status(202).json({
      status: result.status,
      deletion_id: result.operation_id,
      message: result.status === 'failed'
        ? 'Account access is disabled. A deletion step needs attention; support can review and retry it.'
        : 'Account access is disabled and deletion is processing.'
    });
  } catch (error) {
    const currentUser = await userRef.get().catch(() => null);
    if (currentUser?.exists && currentUser.get('deletion_status') === 'pending') {
      clearSession(response);
      return response.status(202).json({
        status: 'pending',
        deletion_id: String(currentUser.get('deletion_operation_id') || ''),
        message: 'Account access is disabled and deletion is processing.'
      });
    }
    return next(error);
  }
});

// POST /api/auth/reset-password
// Body: { token, password }
router.post('/reset-password', async (request, response, next) => {
  try {
    const token = typeof request.body.token === 'string' ? request.body.token : '';
    const password = typeof request.body.password === 'string' ? request.body.password : '';

    if (!token || !password) {
      return response.status(400).json({ error: 'Token and new password are required' });
    }
    if (!isValidPassword(password)) {
      return response.status(400).json({
        error: `Password must be ${PASSWORD_MIN}–${PASSWORD_MAX_BYTES} characters (UTF-8).`
      });
    }

    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const resetRef = getDocument('_password_resets', tokenHash);
    const resetSnapshot = await resetRef.get();

    if (!resetSnapshot.exists) {
      return response.status(400).json({ error: 'This reset link is invalid or has expired.' });
    }

    const resetData = resetSnapshot.data();
    if (!resetData.expires_at || Number(resetData.expires_at) < Date.now()) {
      // Clean up the stale entry.
      await resetRef.delete().catch(() => {});
      return response.status(400).json({ error: 'This reset link has expired. Request a new one.' });
    }

    const userId = resetData.user_id;
    const userRef = getDocument('users', userId);
    const userSnapshot = await userRef.get();
    if (!userSnapshot.exists) {
      await resetRef.delete().catch(() => {});
      return response.status(400).json({ error: 'This reset link is invalid or has expired.' });
    }

    // IMPORTANT: same field name as /register and /login use — password_hash.
    const passwordHash = await bcrypt.hash(password, 12); // match register cost

    await userRef.set({
      password_hash: passwordHash,
      updated_at: new Date()
    }, { merge: true });

    // Consume the reset token so it can't be reused.
    await resetRef.delete().catch(() => {});

    const resetCreatedAt = resetData.created_at?.toDate
      ? resetData.created_at.toDate()
      : new Date(resetData.created_at || Date.now());
    await notifyUserSafely({
      role: userSnapshot.get('role'),
      userId: Number(userId),
      eventKey: `account:${userId}:password-reset:${resetCreatedAt.getTime()}`,
      type: 'security',
      category: 'security',
      title: 'Password reset complete',
      message: 'Your password was changed. If you did not make this change, contact support.',
      navigateTo: 'settings',
      essential: true
    });

    // Invalidate any active session for this user.
    // (Full invalidation of already-issued JWTs would require a tokenVersion
    // check in requireAuth — out of scope here, but recommended.)
    clearSession(response);

    return response.json({ message: 'Password updated. You can now sign in.' });
  } catch (error) {
    return next(error);
  }
});

// ============================================================
// REGISTER / LOGIN / FIREBASE / ME / LOGOUT
// ============================================================

router.post('/register', async (request, response) => {
  if (!config.sessionConfigured) {
    return response.status(503).json({
      error: 'Authentication is not configured'
    });
  }

  const name = normalizeName(request.body?.name);
  const email = typeof request.body.email === 'string'
    ? request.body.email.trim().toLowerCase()
    : '';
  const password = typeof request.body.password === 'string'
    ? request.body.password
    : '';
  const privacyConsent = request.body.privacy_consent === true;
  const marketingEmailConsent = request.body.marketing_email_consent === true;

  if (
    name.length < 2 ||
    name.length > 100 ||
    !emailPattern.test(email) ||
    email.length > 254 ||
    !isValidPassword(password) ||
    !privacyConsent
  ) {
    return response.status(400).json({
      error: !privacyConsent
        ? 'Accept the Terms and Conditions and Privacy Policy to create an account.'
        : `Enter a valid name and email address, and a password between ${PASSWORD_MIN} and ${PASSWORD_MAX_BYTES} UTF-8 bytes`
    });
  }

  const passwordHash = await bcrypt.hash(password, 12);
  const db = getFirestore();

  const emailRef = db.collection('_user_emails').doc(
    crypto.createHash('sha256').update(email).digest('hex')
  );
  const consentId = marketingEmailConsent ? await allocateId('consent_records') : null;

  const user = await db.runTransaction(async (transaction) => {
    const emailSnapshot = await transaction.get(emailRef);

    if (emailSnapshot.exists) return null;

    const counterRef = db.collection('_counters').doc('users');
    const counter = await transaction.get(counterRef);

    const id = (counter.exists ? Number(counter.get('value')) : 0) + 1;

    const userRef = db.collection('users').doc(String(id));
    const profileRef = db.collection('client_profiles').doc(String(id));

    const now = new Date();

    const createdUser = {
      id,
      name,
      email,
      password_hash: passwordHash,
      role: 'client',
      privacy_consent: {
        accepted: true,
        policy_version: PRIVACY_POLICY_VERSION,
        accepted_at: now
      },
      terms_consent: {
        accepted: true,
        terms_version: TERMS_VERSION,
        accepted_at: now
      },
      created_at: now,
      updated_at: now
    };

    const createdProfile = {
      user_id: id,
      name,
      phone: null,
      goal: null,
      height_cm: null,
      created_at: now,
      updated_at: now
    };

    transaction.set(counterRef, { value: id });
    transaction.create(userRef, createdUser);
    transaction.create(emailRef, { user_id: id });
    transaction.create(profileRef, createdProfile);
    if (consentId) {
      transaction.create(db.collection('consent_records').doc(String(consentId)), {
        id: consentId,
        user_id: id,
        channel: 'email',
        status: 'opt_in',
        source: 'registration',
        note: 'Optional marketing email consent',
        recorded_by: id,
        created_at: now,
        opted_in_at: now,
        opted_out_at: null
      });
    }

    return publicUser(createdUser);
  });

  if (!user) {
    return response.status(409).json({
      error: 'An account with that email already exists'
    });
  }

  await notifyAdminsSafely({
    eventKey: `member:${user.id}:registered`,
    type: 'member',
    category: 'members',
    title: 'New member registration',
    message: 'A new member has created an account.',
    navigateTo: 'clients'
  });
  setSession(response, user);

  return response.status(201).json({
    user,
    message: 'Account created successfully'
  });
});

router.post('/login', async (request, response) => {
  if (!config.sessionConfigured) {
    return response.status(503).json({ error: 'Authentication is not configured' });
  }
  const email = typeof request.body.email === 'string' ? request.body.email.trim().toLowerCase() : '';
  const password = typeof request.body.password === 'string' ? request.body.password : '';
  if (!emailPattern.test(email) || !password || Buffer.byteLength(password, 'utf8') > PASSWORD_MAX_BYTES) {
    return response.status(400).json({ error: 'Enter a valid email address and password' });
  }

  const emailHash = crypto.createHash('sha256').update(email).digest('hex');
  const emailSnapshot = await getDocument('_user_emails', emailHash).get();
  const userSnapshot = emailSnapshot.exists
    ? await getDocument('users', emailSnapshot.get('user_id')).get()
    : null;
  const userRecord = userSnapshot?.exists ? userSnapshot.data() : null;
  if (userRecord?.deletion_status === 'pending') {
    return response.status(410).json({ error: 'Account deletion is being processed' });
  }
  if (!userRecord?.password_hash || !(await bcrypt.compare(password, userRecord.password_hash))) {
    return response.status(401).json({ error: 'Invalid email or password' });
  }

  const user = publicUser(userRecord);
  setSession(response, user);
  return response.json({ user, message: 'Login successful' });
});

router.post('/firebase-login', async (request, response) => {
  if (!config.sessionConfigured) {
    return response.status(503).json({
      error: 'Authentication is not configured'
    });
  }

  if (!config.firebaseServiceAccountPath) {
    return response.status(503).json({
      error: 'Firebase is not configured'
    });
  }

  const { token } = request.body || {};

  if (!token || typeof token !== 'string') {
    return response.status(400).json({
      error: 'Firebase token required'
    });
  }

  let decoded;

  try {
    decoded = await getAuth().verifyIdToken(token);
  } catch (error) {
    if (error.status === 503) {
      return response.status(503).json({
        error: error.message
      });
    }

    return response.status(401).json({
      error: 'Invalid Firebase token'
    });
  }

  if (!decoded.email) {
    return response.status(400).json({
      error: 'Firebase token did not include an email'
    });
  }

  const email = decoded.email.trim().toLowerCase();
  const emailHash = crypto.createHash('sha256').update(email).digest('hex');
  const db = getFirestore();

  const user = await db.runTransaction(async (transaction) => {
    const emailRef = db.collection('_user_emails').doc(emailHash);
    const emailSnapshot = await transaction.get(emailRef);

    const firebaseName = normalizeName(
      decoded.name ||
      [decoded.given_name, decoded.family_name]
        .filter(Boolean)
        .join(' ')
    );

    if (emailSnapshot.exists) {
      const userId = emailSnapshot.get('user_id');

      const userRef = db.collection('users').doc(String(userId));
      const profileRef = db.collection('client_profiles').doc(String(userId));

      // Complete all reads before performing writes.
      const userSnapshot = await transaction.get(userRef);
      const profileSnapshot = await transaction.get(profileRef);

      if (!userSnapshot.exists) return null;

      const data = userSnapshot.data();
      if (data.deletion_status === 'pending') return { deletionPending: true };

      const updates = {
        updated_at: new Date()
      };

      if (!data.firebase_uid) {
        updates.firebase_uid = decoded.uid;
      }

      if ((!data.name || data.name === 'Client') && firebaseName) {
        updates.name = firebaseName;
      }

      const finalName = updates.name || data.name || firebaseName || 'Client';

      transaction.set(userRef, updates, { merge: true });

      if (!profileSnapshot.exists) {
        transaction.set(profileRef, {
          user_id: Number(userId),
          name: finalName,
          phone: null,
          goal: null,
          height_cm: null,
          created_at: new Date(),
          updated_at: new Date()
        });
      } else if (updates.name) {
        transaction.set(profileRef, {
          name: updates.name,
          updated_at: new Date()
        }, { merge: true });
      }

      return publicUser({
        ...data,
        ...updates
      });
    }

    return null;
  });

  if (user?.deletionPending) {
    return response.status(410).json({ error: 'Account deletion is being processed' });
  }
  if (!user) {
    return response.status(401).json({
      error: 'No ComboMaster account is linked to this Google sign-in. Create an account with email first.'
    });
  }

  setSession(response, user);

  return response.json({
    user,
    message: 'Signed in successfully'
  });
});

router.get('/me', requireAuth, async (request, response) => {
  const userSnapshot = await getDocument('users', request.auth.sub).get();
  if (!userSnapshot.exists) {
    clearSession(response);
    return response.status(401).json({ error: 'Account no longer exists' });
  }
  return response.json({ user: publicUser(userSnapshot.data()) });
});

router.post('/logout', (_request, response) => {
  clearSession(response);
  response.status(204).end();
});

module.exports = router;
