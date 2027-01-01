const test = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');
const { verifyAccountDeletionIdentity } = require('../src/services/account-deletion-auth');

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
