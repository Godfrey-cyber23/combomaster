const test = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');
const { verifyAccountDeletionIdentity } = require('../src/services/account-deletion-auth');
const {
  accountDeletionBlocker,
  evaluateAccountDeletionRequirements
} = require('../src/services/account-deletion-policy');

test('local account deletion identity requires the current password', async () => {
  const user = {
    email: 'member@example.com',
    password_hash: await bcrypt.hash('correct horse battery staple', 4)
  };
  assert.equal(await verifyAccountDeletionIdentity(user, { password: 'correct horse battery staple' }), true);
  assert.equal(await verifyAccountDeletionIdentity(user, { password: 'wrong-password' }), false);
  assert.equal(await verifyAccountDeletionIdentity(user, {}), false);
});

test('Firebase account deletion identity requires a matching UID and recent auth time', async () => {
  const nowSeconds = 1_800_000_000;
  const user = { firebase_uid: 'firebase-user-1', email: 'member@example.com' };
  const verifyFirebaseToken = async () => ({
    uid: 'firebase-user-1',
    email: 'MEMBER@example.com',
    auth_time: nowSeconds - 120
  });
  assert.equal(await verifyAccountDeletionIdentity(
    user,
    { firebase_id_token: 'signed-token' },
    { nowSeconds, verifyFirebaseToken }
  ), true);
  assert.equal(await verifyAccountDeletionIdentity(
    user,
    { firebase_id_token: 'signed-token' },
    { nowSeconds, verifyFirebaseToken: async () => ({ uid: 'another-user', auth_time: nowSeconds }) }
  ), false);
  assert.equal(await verifyAccountDeletionIdentity(
    user,
    { firebase_id_token: 'signed-token' },
    { nowSeconds, verifyFirebaseToken: async () => ({ uid: user.firebase_uid, auth_time: nowSeconds - 301 }) }
  ), false);
  assert.equal(await verifyAccountDeletionIdentity(
    user,
    { firebase_id_token: 'signed-token' },
    { nowSeconds, verifyFirebaseToken: async () => { throw new Error('invalid token'); } }
  ), false);
});

test('active memberships, pending payments, and unconfirmed provider mandates block deletion', () => {
  const user = { password_hash: 'hash' };
  const activeMembership = evaluateAccountDeletionRequirements(user, [{
    status: 'active',
    current_period_end: new Date('2027-02-01T00:00:00Z')
  }], false, Date.parse('2027-01-01T00:00:00Z'));
  assert.equal(activeMembership.can_delete, false);
  assert.equal(accountDeletionBlocker(activeMembership).code, 'active_subscription');

  const pendingCheckout = evaluateAccountDeletionRequirements(user, [], true);
  assert.equal(pendingCheckout.can_delete, false);
  assert.equal(accountDeletionBlocker(pendingCheckout).code, 'pending_payment');

  const providerMandate = evaluateAccountDeletionRequirements(user, [{
    status: 'cancelled',
    mandate_id: 'external-mandate-1'
  }], false);
  assert.equal(providerMandate.can_delete, false);
  assert.equal(accountDeletionBlocker(providerMandate).code, 'provider_cancellation_required');
});

test('expired or cancellation-scheduled memberships do not block deletion', () => {
  const user = { firebase_uid: 'firebase-user' };
  const requirements = evaluateAccountDeletionRequirements(user, [{
    status: 'cancelled',
    cancel_at_period_end: true,
    plan_name: 'Standard',
    current_period_end: new Date('2027-01-02T00:00:00Z')
  }], false, Date.parse('2027-01-01T00:00:00Z'));
  assert.equal(requirements.method, 'firebase');
  assert.equal(requirements.membership.cancellation_scheduled, true);
  assert.equal(requirements.can_delete, true);
  assert.equal(accountDeletionBlocker(requirements), null);

  const expired = evaluateAccountDeletionRequirements(user, [{
    status: 'active',
    current_period_end: new Date('2026-12-31T00:00:00Z')
  }], false, Date.parse('2027-01-01T00:00:00Z'));
  assert.equal(expired.can_delete, true);

  const cancelledProviderMandate = evaluateAccountDeletionRequirements(user, [{
    status: 'cancelled',
    mandate_id: 'external-mandate-2',
    provider_cancellation_status: 'cancelled'
  }], false);
  assert.equal(cancelledProviderMandate.can_delete, true);
});
