const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { registerNotificationRoutes } = require('../src/services/notifications');

function createStorage(rows) {
  const notifications = new Map(rows.map((row) => [row.id, { ...row }]));
  let updates = 0;

  function snapshot(id) {
    const row = notifications.get(id);
    if (!row) return { exists: false, id, get: () => undefined };
    return {
      exists: true,
      id,
      get: (field) => row[field],
      data: () => ({ ...row })
    };
  }

  class Query {
    constructor(filters = [], orders = [], pageLimit = null) {
      this.filters = filters;
      this.orders = orders;
      this.pageLimit = pageLimit;
    }

    where(field, operator, value) {
      return new Query([...this.filters, [field, operator, value]], this.orders, this.pageLimit);
    }

    orderBy(field, direction) {
      return new Query(this.filters, [...this.orders, [field, direction]], this.pageLimit);
    }

    limit(value) {
      return new Query(this.filters, this.orders, value);
    }

    matchingRows() {
      let matches = [...notifications.entries()]
        .filter(([, row]) => this.filters.every(([field, operator, value]) =>
          operator === '==' && row[field] === value
        ));
      for (const [field, direction] of this.orders) {
        matches.sort(([idA, a], [idB, b]) => {
          const valueA = field === '__name__' ? idA : a[field];
          const valueB = field === '__name__' ? idB : b[field];
          const result = valueA < valueB ? -1 : valueA > valueB ? 1 : 0;
          return direction === 'desc' ? -result : result;
        });
      }
      return this.pageLimit === null ? matches : matches.slice(0, this.pageLimit);
    }

    count() {
      return {
        get: async () => ({ data: () => ({ count: this.matchingRows().length }) })
      };
    }

    async get() {
      const docs = this.matchingRows().map(([id]) => ({
        ...snapshot(id),
        ref: { id }
      }));
      return { docs, empty: docs.length === 0 };
    }
  }

  return {
    notifications,
    get updates() {
      return updates;
    },
    getCollection(name) {
      assert.equal(name, 'notifications');
      return new Query();
    },
    getDocument(name, id) {
      assert.equal(name, 'notifications');
      return {
        get: async () => snapshot(id),
        update: async (changes) => {
          updates += 1;
          Object.assign(notifications.get(id), changes);
        }
      };
    }
  };
}

async function withNotificationApi(storage, callback) {
  const app = express();
  const router = express.Router();
  router.use((request, _response, next) => {
    request.auth = {
      sub: request.headers['x-user-id'] || '7',
      role: request.headers['x-role'] || 'admin'
    };
    next();
  });
  registerNotificationRoutes(router, 'admin', storage);
  app.use('/api/admin', router);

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

function makeNotification(id, overrides = {}) {
  return {
    id,
    user_id: 7,
    recipient_role: 'admin',
    type: 'booking',
    category: 'bookings',
    title: 'Booking updated',
    message: 'A member updated a booking.',
    navigate_to: 'bookings',
    is_read: false,
    created_at: new Date('2027-01-01T12:00:00Z'),
    read_at: null,
    ...overrides
  };
}

test('admin notification list and count are scoped to the authenticated admin', async () => {
  const storage = createStorage([
    makeNotification('bk-5'),
    makeNotification('other-admin', { user_id: 8 }),
    makeNotification('client-record', { recipient_role: 'client' })
  ]);
  await withNotificationApi(storage, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/admin/notifications`);
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.deepEqual(result.items.map((row) => row.id), ['bk-5']);
    assert.equal(result.unread_count, 1);
  });
});

test('admin can mark a persisted legacy ID read idempotently and the unread count persists', async () => {
  const storage = createStorage([makeNotification('bk-5')]);
  await withNotificationApi(storage, async (baseUrl) => {
    const url = `${baseUrl}/api/admin/notifications/bk-5/read`;
    const first = await fetch(url, { method: 'PATCH' });
    assert.equal(first.status, 200);
    assert.deepEqual(await first.json(), { read: true, unread_count: 0 });
    assert.equal(storage.notifications.get('bk-5').is_read, true);

    const alreadyRead = await fetch(url, { method: 'PATCH' });
    assert.equal(alreadyRead.status, 200);
    assert.deepEqual(await alreadyRead.json(), { read: true, unread_count: 0 });
    assert.equal(storage.updates, 1);
  });
});

test('missing or non-owned admin notification IDs return 404 without changing data', async () => {
  const storage = createStorage([
    makeNotification('bk-5'),
    makeNotification('owned-by-another-admin', { user_id: 8 })
  ]);
  await withNotificationApi(storage, async (baseUrl) => {
    for (const id of ['missing', 'owned-by-another-admin']) {
      const response = await fetch(`${baseUrl}/api/admin/notifications/${id}/read`, {
        method: 'PATCH'
      });
      assert.equal(response.status, 404);
      assert.deepEqual(await response.json(), { error: 'Notification not found.' });
    }
    const wrongRole = await fetch(`${baseUrl}/api/admin/notifications/bk-5/read`, {
      method: 'PATCH',
      headers: { 'x-role': 'client' }
    });
    assert.equal(wrongRole.status, 403);
    assert.equal(storage.updates, 0);
  });
});
