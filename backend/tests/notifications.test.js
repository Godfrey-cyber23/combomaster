const test = require('node:test');
const assert = require('node:assert/strict');
const config = require('../src/config');
const { app } = require('../server');
const {
  defaultPreferences,
  isValidNotificationId,
  notificationDocumentId,
  validatePreferenceChanges
} = require('../src/services/notifications');

async function withServer(callback) {
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    await callback(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }
}

test('notification document IDs are deterministic and scoped to recipient and role', () => {
  const id = notificationDocumentId('client', 17, 'payment:ref-1:successful');
  assert.match(id, /^[a-f0-9]{64}$/);
  assert.equal(id, notificationDocumentId('client', 17, 'payment:ref-1:successful'));
  assert.notEqual(id, notificationDocumentId('client', 18, 'payment:ref-1:successful'));
  assert.notEqual(id, notificationDocumentId('admin', 17, 'payment:ref-1:successful'));
  assert.throws(() => notificationDocumentId('client', 17, 'private email@example.com'));
});

test('notification ID validation accepts safe document IDs and rejects path-like IDs', () => {
  assert.equal(isValidNotificationId('bk-5'), true);
  assert.equal(isValidNotificationId('a'.repeat(64)), true);
  assert.equal(isValidNotificationId('../other-user'), false);
  assert.equal(isValidNotificationId(''), false);
  assert.equal(isValidNotificationId('x'.repeat(129)), false);
});

test('notification preference changes accept only supported boolean categories', () => {
  assert.deepEqual(defaultPreferences('client'), {
    bookings: true,
    coaching: true,
    plans: true
  });
  assert.deepEqual(validatePreferenceChanges('admin', {
    messages: false,
    bookings: true
  }), { value: { messages: false, bookings: true } });
  assert.match(validatePreferenceChanges('client', {
    payments: false
  }).error, /valid notification categories/);
  assert.match(validatePreferenceChanges('client', {
    coaching: 'off'
  }).error, /boolean values/);
});

test('notification reads and preference changes require the matching authenticated role', async () => {
  await withServer(async (baseUrl) => {
    const requests = [
      ['GET', '/api/client/notifications'],
      ['GET', '/api/client/notifications/unread-count'],
      ['GET', '/api/client/notification-preferences'],
      ['PUT', '/api/client/notification-preferences'],
      ['PATCH', '/api/client/notifications/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/read'],
      ['POST', '/api/client/notifications/read-all'],
      ['DELETE', '/api/client/notifications/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'],
      ['GET', '/api/admin/notifications'],
      ['GET', '/api/admin/notifications/unread-count'],
      ['PATCH', '/api/admin/notifications/bk-5/read'],
      ['DELETE', '/api/admin/notifications/bk-5'],
      ['GET', '/api/admin/notification-preferences'],
      ['PUT', '/api/admin/notification-preferences'],
      ['POST', '/api/admin/notifications/read-all']
    ];
    for (const [method, path] of requests) {
      const response = await fetch(`${baseUrl}${path}`, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: ['PUT', 'POST', 'PATCH'].includes(method) ? '{}' : undefined
      });
      assert.equal(
        response.status,
        config.sessionConfigured ? 401 : 503,
        `${method} ${path} must require authentication`
      );
    }
  });
});
