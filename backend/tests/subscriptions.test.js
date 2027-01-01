const test = require('node:test');
const assert = require('node:assert/strict');
const config = require('../src/config');
const { app } = require('../server');
const {
  addBillingPeriod,
  validatePlan
} = require('../src/services/subscriptions');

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

test('billing period addition preserves month-end dates without rolling months', () => {
  assert.equal(
    addBillingPeriod(new Date('2024-01-31T12:00:00.000Z'), 'monthly').toISOString(),
    '2024-02-29T12:00:00.000Z'
  );
  assert.equal(
    addBillingPeriod(new Date('2025-11-30T12:00:00.000Z'), 'quarterly').toISOString(),
    '2026-02-28T12:00:00.000Z'
  );
  assert.equal(
    addBillingPeriod(new Date('2024-02-29T12:00:00.000Z'), 'yearly').toISOString(),
    '2025-02-28T12:00:00.000Z'
  );
});

test('subscription plan validation requires all backend-owned ZMW prices', () => {
  const valid = validatePlan({
    id: 'my-plan',
    name: 'My Plan',
    description: 'A plan',
    currency: 'ZMW',
    prices: { monthly: 100, quarterly: 250, yearly: 900 },
    features: ['Gym access'],
    trial_eligible: true,
    trial_days: 7,
    is_active: true
  }, { creating: true });

  assert.equal(valid.error, undefined);
  assert.deepEqual(valid.value.prices, { monthly: 100, quarterly: 250, yearly: 900 });

  const incomplete = validatePlan({
    id: 'my-plan',
    name: 'My Plan',
    currency: 'ZMW',
    prices: { monthly: 100, quarterly: 250, annual: 900 },
    features: [],
    trial_days: 7
  }, { creating: true });
  assert.match(incomplete.error, /all billing periods/);

  const wrongCurrency = validatePlan({
    id: 'my-plan',
    name: 'My Plan',
    currency: 'USD',
    prices: { monthly: 100, quarterly: 250, yearly: 900 },
    features: [],
    trial_days: 7
  }, { creating: true });
  assert.match(wrongCurrency.error, /ZMW/);
});

test('member subscription routes require an authenticated client session', async () => {
  await withServer(async (baseUrl) => {
    for (const [path, method] of [
      ['/api/subscriptions/me', 'GET'],
      ['/api/subscriptions/trial', 'POST'],
      ['/api/subscriptions/cancel', 'POST'],
      ['/api/client/payments', 'GET'],
      ['/api/client/notifications', 'GET'],
      ['/api/client/consent', 'GET'],
      ['/api/client/consent', 'POST'],
      ['/api/client/messages/read', 'POST'],
      ['/api/auth/account/deletion-requirements', 'GET'],
      ['/api/auth/account', 'DELETE'],
      ['/api/admin/account-deletions', 'GET']
    ]) {
      const response = await fetch(`${baseUrl}${path}`, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: method === 'POST' ? '{}' : undefined
      });
      assert.equal(response.status, config.sessionConfigured ? 401 : 503, `${path} must require authentication`);
    }
  });
});

test('public plan catalogue reports unavailable storage instead of returning an empty catalogue', {
  skip: Boolean(config.firebaseServiceAccountPath)
}, async () => {
  await withServer(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/subscriptions/plans`);
    assert.equal(response.status, 503);
    assert.match((await response.json()).error, /Firestore is not configured/);
  });
});
