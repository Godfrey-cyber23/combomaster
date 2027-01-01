const crypto = require('node:crypto');
const express = require('express');
const config = require('../config');
const { getCollection, getDocument, getFirestore, listDocuments } = require('../firestore');
const { requireAuth } = require('../middleware/auth');
const {
  notifyAdminsSafely,
  notifyUserSafely
} = require('../services/notifications');
const {
  asDate,
  createSubscriptionFromPayment,
  getCurrentSubscription,
  getPlan
} = require('../services/subscriptions');

const router = express.Router();
const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const referencePattern = /^[0-9a-f-]{36}$/i;
const currency = 'ZMW';
const flutterwaveApi = 'https://api.flutterwave.com/v3';

router.use((_request, response, next) => {
  response.setHeader('Cache-Control', 'no-store');
  next();
});

function isConfigured() {
  if (!config.flutterwaveSecretKey || !config.flutterwaveWebhookSecretHash) return false;
  try {
    const appUrl = new URL(config.publicAppUrl);
    return (appUrl.protocol === 'https:' ||
      (config.nodeEnv !== 'production' && appUrl.hostname === 'localhost')) &&
      !appUrl.username && !appUrl.password && !appUrl.search && !appUrl.hash;
  } catch (_error) {
    return false;
  }
}

function parsePrice(value) {
  const match = typeof value === 'string' &&
    value.trim().match(/^(?:K\s*)?(\d{1,3}(?:,\d{3})*|\d+)(?:\.(\d{1,2}))?$/);
  if (!match) return null;
  const amount = Number(`${match[1].replace(/,/g, '')}${match[2] ? `.${match[2]}` : ''}`);
  return Number.isSafeInteger(Math.round(amount * 100)) && amount > 0 ? amount : null;
}

function validWebhookSecret(header) {
  if (typeof header !== 'string') return false;
  const received = Buffer.from(header);
  const expected = Buffer.from(config.flutterwaveWebhookSecretHash);
  return received.length === expected.length && crypto.timingSafeEqual(received, expected);
}

async function flutterwaveRequest(path, options = {}) {
  const response = await fetch(`${flutterwaveApi}${path}`, {
    ...options,
    signal: AbortSignal.timeout(15000),
    headers: {
      Authorization: `Bearer ${config.flutterwaveSecretKey}`,
      'Content-Type': 'application/json',
      ...options.headers
    }
  });
  let body;
  try {
    body = await response.json();
  } catch (_error) {
    throw new Error('Flutterwave returned an invalid response');
  }
  if (!response.ok || body.status !== 'success') {
    throw new Error(`Flutterwave request failed (${response.status})`);
  }
  return body.data;
}

async function updateOrderFromTransaction(transactionId, reference) {
  const orderRef = getDocument('shop_orders', reference);
  const order = await orderRef.get();
  if (!order.exists) return 'not_found';

  const transaction = await flutterwaveRequest(
    `/transactions/${encodeURIComponent(transactionId)}/verify`
  );
  if (transaction.tx_ref !== reference || String(transaction.id) !== String(transactionId)) {
    console.warn('[payments] Flutterwave verification returned a mismatched transaction.');
    return 'pending';
  }
  if (transaction.currency !== currency) {
    await setOrderStatus(reference, 'failed');
    return 'failed';
  }

  const expectedCents = Math.round(Number(order.get('amount')) * 100);
  const paidCents = Math.round(Number(transaction.amount) * 100);
  if (transaction.status !== 'successful') {
    if (!['failed', 'cancelled'].includes(String(transaction.status).toLowerCase())) {
      return 'pending';
    }
    await setOrderStatus(reference, 'failed');
    return 'failed';
  }
  if (paidCents !== expectedCents) {
    await setOrderStatus(reference, 'failed');
    return 'failed';
  }

  await setOrderStatus(reference, 'successful', {
    flutterwave_transaction_id: String(transaction.id)
  });
  return 'successful';
}

async function setOrderStatus(reference, status, extra = {}) {
  const orderRef = getDocument('shop_orders', reference);
  const changed = await getFirestore().runTransaction(async (transaction) => {
    const order = await transaction.get(orderRef);
    if (!order.exists || order.get('status') === status || order.get('status') === 'successful') {
      return false;
    }
    transaction.update(orderRef, { status, ...extra, updated_at: new Date() });
    return true;
  });
  if (changed) {
    await notifyAdminsSafely({
      eventKey: `order:${reference}:${status}`,
      type: 'order',
      category: 'orders',
      title: status === 'successful' ? 'Order payment successful' : 'Order payment failed',
      message: status === 'successful'
        ? 'A shop order payment was verified successfully.'
        : 'A shop order payment could not be completed.',
      navigateTo: 'payments',
      essential: true
    });
  }
}

async function notifySubscriptionPayment(reference, payment, status) {
  const messages = {
    pending: {
      memberTitle: 'Membership payment pending',
      memberMessage: 'Your membership payment is pending. Check Payments before retrying.',
      adminTitle: 'Membership checkout started',
      adminMessage: 'A member started a membership checkout.'
    },
    failed: {
      memberTitle: 'Membership payment not completed',
      memberMessage: 'Your membership payment could not be completed. Check Payments before trying again.',
      adminTitle: 'Membership payment failed',
      adminMessage: 'A membership payment could not be completed.'
    },
    successful: {
      memberTitle: 'Membership payment confirmed',
      memberMessage: 'Your payment was confirmed and your membership is active.',
      adminTitle: 'Membership payment successful',
      adminMessage: 'A membership payment was verified and membership access was activated.'
    }
  };
  const copy = messages[status];
  if (!copy) return;
  const eventKey = `subscription-payment:${reference}:${status}`;
  const deliveries = [
    notifyAdminsSafely({
      eventKey,
      type: 'payment',
      category: 'payments',
      title: copy.adminTitle,
      message: copy.adminMessage,
      navigateTo: 'payments',
      essential: true
    })
  ];
  if (Number.isSafeInteger(Number(payment.user_id)) && Number(payment.user_id) > 0 &&
      payment.account_deleted !== true) {
    deliveries.push(notifyUserSafely({
      role: 'client',
      userId: Number(payment.user_id),
      eventKey,
      type: status === 'successful' ? 'subscription' : 'payment',
      category: 'payments',
      title: copy.memberTitle,
      message: copy.memberMessage,
      navigateTo: 'payments',
      essential: true
    }));
  }
  await Promise.all(deliveries);
}

async function setSubscriptionPaymentStatus(reference, status, extra = {}) {
  const paymentRef = getDocument('subscription_payments', reference);
  const payment = await getFirestore().runTransaction(async (transaction) => {
    const payment = await transaction.get(paymentRef);
    if (!payment.exists || payment.get('status') === 'successful') return;
    const userRef = getDocument('users', payment.get('user_id'));
    const user = await transaction.get(userRef);
    if (payment.get('status') !== status) {
      transaction.update(paymentRef, { status, ...extra, updated_at: new Date() });
    }
    if (user.exists && user.get('subscription_pending_payment_id') === reference) {
      transaction.set(userRef, { subscription_pending_payment_id: null, updated_at: new Date() }, { merge: true });
    }
    return payment.data();
  });
  if (payment && status === 'failed') await notifySubscriptionPayment(reference, payment, 'failed');
}

async function updateSubscriptionFromTransaction(transactionId, reference) {
  const paymentRef = getDocument('subscription_payments', reference);
  const paymentSnapshot = await paymentRef.get();
  if (!paymentSnapshot.exists) return 'not_found';
  const payment = paymentSnapshot.data();
  if (payment.status === 'successful') {
    await notifySubscriptionPayment(reference, payment, 'successful');
    return 'successful';
  }

  const transaction = await flutterwaveRequest(
    `/transactions/${encodeURIComponent(transactionId)}/verify`
  );
  if (transaction.tx_ref !== reference || String(transaction.id) !== String(transactionId)) {
    console.warn('[payments] Flutterwave verification returned a mismatched subscription transaction.');
    return 'pending';
  }
  if (String(transaction.status).toLowerCase() !== 'successful') {
    if (['failed', 'cancelled'].includes(String(transaction.status).toLowerCase())) {
      await setSubscriptionPaymentStatus(reference, 'failed', {
        flutterwave_transaction_id: String(transaction.id),
        failure_reason: String(transaction.status).toLowerCase()
      });
      return 'failed';
    }
    await notifySubscriptionPayment(reference, payment, 'pending');
    return 'pending';
  }

  const expectedCents = Math.round(Number(payment.amount) * 100);
  const paidCents = Math.round(Number(transaction.amount) * 100);
  if (String(transaction.currency).toUpperCase() !== String(payment.currency).toUpperCase() ||
      paidCents !== expectedCents || payment.currency !== currency ||
      (!payment.user_id && !payment.account_deleted) || !payment.plan_id || !payment.billing_period) {
    await setSubscriptionPaymentStatus(reference, 'failed', {
      flutterwave_transaction_id: String(transaction.id),
      failure_reason: 'payment_details_mismatch'
    });
    return 'failed';
  }
  const result = await createSubscriptionFromPayment(reference, transaction);
  if (result === 'successful') {
    await notifySubscriptionPayment(reference, payment, 'successful');
  } else if (result === 'account_deleted' || result === 'review') {
    await notifyAdminsSafely({
      eventKey: `subscription-payment:${reference}:${result}`,
      type: 'payment',
      category: 'operations',
      title: 'Membership payment needs review',
      message: 'A verified membership payment could not be applied automatically.',
      navigateTo: 'payments',
      essential: true
    });
  }
  return result;
}

/* ═══════════════════════════════════════════════════════
   SUBSCRIPTION CHECKOUT
   ═══════════════════════════════════════════════════════ */
router.post('/subscribe', requireAuth, async (request, response) => {
  if (!isConfigured()) {
    return response.status(503).json({
      error: 'Subscription checkout is not configured yet. Contact support.'
    });
  }

  if (request.auth.role !== 'client') return response.status(403).json({ error: 'Client access is required.' });
  const planId = typeof request.body.plan_id === 'string' ? request.body.plan_id.trim() : '';
  const period = typeof request.body.billing_period === 'string' ? request.body.billing_period.trim() : '';
  if (!/^[a-z0-9][a-z0-9_-]{0,59}$/.test(planId)) {
    return response.status(400).json({ error: 'Choose a valid subscription plan.' });
  }
  if (!['monthly', 'quarterly', 'yearly'].includes(period)) {
    return response.status(400).json({ error: 'Choose a supported billing period.' });
  }
  const plan = await getPlan(planId);
  if (!plan || plan.is_active !== true) return response.status(400).json({ error: 'This plan is unavailable.' });
  const amount = Number(plan.prices?.[period]);
  if (!Number.isFinite(amount) || amount <= 0 || plan.currency !== currency) {
    return response.status(400).json({ error: 'This plan has no valid price for the selected billing period.' });
  }

  const txRef = crypto.randomUUID();
  const userId = Number(request.auth.sub);
  const currentSubscription = await getCurrentSubscription(userId);
  const currentExpiry = currentSubscription &&
    asDate(currentSubscription.trial_ends_at || currentSubscription.current_period_end);
  if (currentExpiry && currentExpiry.getTime() > Date.now() &&
      ['active', 'trialing', 'cancelled'].includes(currentSubscription.status)) {
    return response.status(409).json({
      error: currentSubscription.status === 'trialing'
        ? 'Your free trial is active. Paid checkout becomes available after it expires.'
        : 'Your membership is active through its expiry date. Renew after it expires.'
    });
  }
  const userRef = getDocument('users', userId);
  const paymentRef = getDocument('subscription_payments', txRef);
  const now = new Date();
  const payment = {
    id: txRef,
    tx_ref: txRef,
    user_id: userId,
    plan_id: plan.id,
    plan_name: plan.name,
    billing_period: period,
    amount,
    currency,
    status: 'pending',
    gateway: 'flutterwave',
    flutterwave_transaction_id: null,
    created_at: now,
    updated_at: now
  };
  const pending = await getFirestore().runTransaction(async (transaction) => {
    const [userSnapshot, previousPayment] = await Promise.all([
      transaction.get(userRef),
      transaction.get(paymentRef)
    ]);
    if (!userSnapshot.exists || userSnapshot.get('role') !== 'client') return 'account_missing';
    if (userSnapshot.get('deletion_status') === 'pending') return 'account_deleting';
    const membershipStatus = userSnapshot.get('membership_status');
    const membershipExpiry = asDate(userSnapshot.get('membership_expires_at'));
    if (['active', 'trialing', 'cancelled'].includes(membershipStatus) &&
        membershipExpiry && membershipExpiry.getTime() > now.getTime()) return 'membership_active';
    const existingId = userSnapshot.get('subscription_pending_payment_id');
    if (existingId) {
      const oldRef = getDocument('subscription_payments', existingId);
      const oldPayment = await transaction.get(oldRef);
      if (oldPayment.exists && oldPayment.get('status') === 'pending') {
        const createdAt = oldPayment.get('created_at');
        const createdMs = createdAt?.toDate ? createdAt.toDate().getTime() : new Date(createdAt).getTime();
        if (Number.isFinite(createdMs) && now.getTime() - createdMs < 30 * 60 * 1000) return 'checkout_pending';
        transaction.update(oldRef, { status: 'abandoned', failure_reason: 'checkout_expired', updated_at: now });
      }
    }
    if (previousPayment.exists) return 'reference_conflict';
    transaction.create(paymentRef, payment);
    transaction.set(userRef, { subscription_pending_payment_id: txRef, updated_at: now }, { merge: true });
    return 'created';
  });
  if (pending === 'account_deleting') return response.status(410).json({
    error: 'Account deletion is being processed. Membership checkout is unavailable.'
  });
  if (pending === 'account_missing') return response.status(401).json({ error: 'Account not found.' });
  if (pending === 'membership_active') return response.status(409).json({
    error: 'Your membership is active through its expiry date. Renew after it expires.'
  });
  if (pending === 'checkout_pending') return response.status(409).json({ error: 'A checkout is already pending. Complete or wait for it to expire before trying again.' });
  if (pending !== 'created') return response.status(409).json({ error: 'Could not create a unique payment reference. Please retry.' });

  const userSnapshot = await userRef.get();
  const user = userSnapshot.data();
  await notifySubscriptionPayment(txRef, payment, 'pending');

  try {
    const checkout = await flutterwaveRequest('/payments', {
      method: 'POST',
      body: JSON.stringify({
        tx_ref: txRef,
        amount: amount.toFixed(2),
        currency,
        redirect_url: new URL('/api/payments/callback', config.publicAppUrl).toString(),
        payment_options: 'card,mobilemoneyzambia',
        customer: { email: user.email, name: user.name },
        customizations: {
          title: `ComboMaster ${plan.name}`,
          description: `${period} membership — ${plan.name}`,
          logo: 'https://res.cloudinary.com/xfcqi4ts/image/upload/v1788711230/gym_logo.jpg'
        },
        meta: { type: 'subscription', plan_id: plan.id, user_id: userId, billing_period: period }
      })
    });
    const checkoutUrl = new URL(checkout.link);
    if (checkoutUrl.origin !== 'https://checkout.flutterwave.com') {
      throw new Error('Flutterwave returned an untrusted checkout URL');
    }
    return response.status(201).json({
      checkout_url: checkoutUrl.toString(),
      tx_ref: txRef,
      plan: { id: plan.id, name: plan.name },
      billing_period: period,
      amount,
      currency
    });
  } catch (error) {
    await setSubscriptionPaymentStatus(txRef, 'failed', { failure_reason: 'checkout_initialization_failed' });
    console.error('[payments] Subscription checkout failed:', error.message);
    return response.status(502).json({
      error: 'Could not start subscription checkout. Please try again.'
    });
  }
});

/* ═══════════════════════════════════════════════════════
   SHOP CHECKOUT
   ═══════════════════════════════════════════════════════ */
router.post('/checkout', async (request, response) => {
  if (!isConfigured()) {
    return response.status(503).json({
      error: 'Flutterwave checkout is not configured. Contact the store for assistance.'
    });
  }

  const customer = request.body.customer;
  const name = typeof customer?.name === 'string' ? customer.name.trim() : '';
  const email = typeof customer?.email === 'string' ? customer.email.trim().toLowerCase() : '';
  const phone = typeof customer?.phone === 'string' ? customer.phone.trim() : '';
  const method = request.body.payment_method;
  const requestedItems = request.body.items;

  if (name.length < 2 || name.length > 100 || !emailPattern.test(email) || email.length > 254 ||
      phone.length > 32 || (phone && (!/^[+\d\s()-]{7,32}$/.test(phone) ||
        phone.replace(/\D/g, '').length < 7)) ||
      (method === 'mobile' && !phone) ||
      !['card', 'mobile'].includes(method) || !Array.isArray(requestedItems) ||
      requestedItems.length < 1 || requestedItems.length > 20) {
    return response.status(400).json({ error: 'Enter valid checkout details and cart items.' });
  }

  const quantities = new Map();
  for (const item of requestedItems) {
    if (!item || typeof item.name !== 'string' || item.name.length > 160 ||
        !Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > 99 ||
        quantities.has(item.name)) {
      return response.status(400).json({ error: 'Cart items are invalid.' });
    }
    quantities.set(item.name, item.quantity);
  }

  const names = [...quantities.keys()];
  const catalog = await listDocuments('site_content', {
    filters: [['page_key', '==', 'shop'], ['kind', '==', 'product']], limit: 500
  });
  const products = catalog.filter((product) => product.is_published && quantities.has(product.title));
  if (products.length !== names.length ||
      new Set(products.map((product) => product.title)).size !== products.length) {
    return response.status(400).json({ error: 'One or more cart products are unavailable. Refresh the shop and try again.' });
  }

  const items = products.map((product) => {
    const unitPrice = parsePrice(product.price);
    if (unitPrice === null) return null;
    const quantity = quantities.get(product.title);
    return {
      product_id: product.id,
      title: product.title,
      category: product.category,
      unit: product.unit,
      unit_price: unitPrice,
      quantity,
      subtotal: Math.round(unitPrice * quantity * 100) / 100
    };
  });
  if (items.some((item) => !item)) {
    return response.status(400).json({
      error: 'A product has an invalid price. Please contact the store to complete your order.'
    });
  }

  const amount = Math.round(items.reduce((sum, item) => sum + item.subtotal, 0) * 100) / 100;
  if (!Number.isFinite(amount) || amount <= 0 || amount > 9999999999.99) {
    return response.status(400).json({ error: 'The order total is outside the supported payment range.' });
  }
  const reference = crypto.randomUUID();
  await getCollection('shop_orders').doc(reference).create({
    tx_ref: reference, customer_name: name, customer_email: email,
    customer_phone: phone || null, payment_method: method, currency, amount, items,
    status: 'pending', flutterwave_transaction_id: null, created_at: new Date(), updated_at: new Date()
  });
  await notifyAdminsSafely({
    eventKey: `order:${reference}:created`,
    type: 'order',
    category: 'orders',
    title: 'New shop order',
    message: 'A new shop order is awaiting payment verification.',
    navigateTo: 'payments',
    essential: true
  });

  try {
    const appUrl = new URL(config.publicAppUrl);
    const checkout = await flutterwaveRequest('/payments', {
      method: 'POST',
      body: JSON.stringify({
        tx_ref: reference,
        amount: amount.toFixed(2),
        currency,
        redirect_url: new URL('/api/payments/callback', appUrl).toString(),
        payment_options: method === 'card' ? 'card' : 'mobilemoneyzambia',
        customer: { email, name, ...(phone ? { phonenumber: phone } : {}) },
        customizations: {
          title: 'ComboMaster Fitness',
          description: `Order ${reference.slice(0, 8)}`,
          logo: 'https://res.cloudinary.com/xfcqi4ts/image/upload/v1788711230/gym_logo.jpg'
        },
        meta: { order_reference: reference }
      })
    });
    const checkoutUrl = new URL(checkout.link);
    if (checkoutUrl.origin !== 'https://checkout.flutterwave.com') {
      throw new Error('Flutterwave returned an untrusted checkout URL');
    }
    return response.status(201).json({ checkout_url: checkoutUrl.toString(), tx_ref: reference });
  } catch (error) {
    await setOrderStatus(reference, 'failed');
    console.error('[payments] Checkout could not be started:', error.message);
    return response.status(502).json({
      error: 'We could not start checkout. Please try again or contact the store.'
    });
  }
});

/* ═══════════════════════════════════════════════════════
   CALLBACK / STATUS / WEBHOOK
   ═══════════════════════════════════════════════════════ */
router.get('/callback', async (request, response) => {
  const reference = typeof request.query.tx_ref === 'string' ? request.query.tx_ref : '';
  const transactionId = typeof request.query.transaction_id === 'string'
    ? request.query.transaction_id
    : '';
  let status = 'pending';

  if (isConfigured() && referencePattern.test(reference) && /^\d{1,30}$/.test(transactionId)) {
    try {
      const subscription = await getDocument('subscription_payments', reference).get();
      status = subscription.exists
        ? await updateSubscriptionFromTransaction(transactionId, reference)
        : await updateOrderFromTransaction(transactionId, reference);
    } catch (error) {
      console.error('[payments] Callback verification failed:', error.message);
    }
  } else if (referencePattern.test(reference) &&
      ['cancelled', 'canceled', 'failed'].includes(String(request.query.status || '').toLowerCase())) {
    try {
      const subscription = await getDocument('subscription_payments', reference).get();
      if (subscription.exists) {
        await setSubscriptionPaymentStatus(reference, 'failed', { failure_reason: 'checkout_abandoned' });
        status = 'failed';
      }
    } catch (error) {
      console.error('[payments] Could not close abandoned subscription checkout:', error.message);
    }
  }
  const resultUrl = new URL('/payment-result.html', config.publicAppUrl || 'http://localhost');
  if (referencePattern.test(reference)) resultUrl.searchParams.set('tx_ref', reference);
  resultUrl.searchParams.set('status', status);
  return response.redirect(303, resultUrl.toString());
});

router.get('/subscription/:reference', requireAuth, async (request, response) => {
  const reference = request.params.reference;
  if (!referencePattern.test(reference)) return response.status(404).json({ error: 'Payment not found.' });
  const snapshot = await getDocument('subscription_payments', reference).get();
  if (!snapshot.exists || Number(snapshot.get('user_id')) !== Number(request.auth.sub)) {
    return response.status(404).json({ error: 'Payment not found.' });
  }
  const payment = snapshot.data();
  response.setHeader('Cache-Control', 'no-store');
  response.json({
    tx_ref: payment.tx_ref,
    status: payment.status,
    plan_id: payment.plan_id,
    plan_name: payment.plan_name,
    billing_period: payment.billing_period,
    currency: payment.currency,
    amount: payment.amount
  });
});

router.get('/:reference', async (request, response) => {
  if (!referencePattern.test(request.params.reference)) {
    return response.status(404).json({ error: 'Order not found.' });
  }
  const orderSnapshot = await getDocument('shop_orders', request.params.reference).get();
  if (!orderSnapshot.exists) return response.status(404).json({ error: 'Order not found.' });
  const order = orderSnapshot.data();
  return response.json({
    tx_ref: order.tx_ref,
    status: order.status,
    currency: order.currency,
    amount: Number(order.amount)
  });
});

router.post('/webhook', async (request, response) => {
  if (!isConfigured()) {
    return response.status(503).json({ error: 'Payment notifications are not configured.' });
  }
  if (!validWebhookSecret(request.get('verif-hash'))) {
    return response.status(401).json({ error: 'Invalid webhook signature.' });
  }

  const transaction = request.body.data;
  const reference = transaction?.tx_ref;
  const transactionId = transaction?.id;
  if (request.body.event !== 'charge.completed' || !referencePattern.test(reference || '') ||
      !/^\d{1,30}$/.test(String(transactionId || ''))) {
    return response.status(200).json({ received: true });
  }

  try {
    const subscription = await getDocument('subscription_payments', reference).get();
    const status = subscription.exists
      ? await updateSubscriptionFromTransaction(String(transactionId), reference)
      : await updateOrderFromTransaction(String(transactionId), reference);
    if (status === 'not_found') {
      console.warn('[payments] Webhook references an unknown order.');
    }
    return response.status(200).json({ received: true });
  } catch (error) {
    console.error('[payments] Webhook verification failed:', error.message);
    return response.status(500).json({ error: 'Payment notification could not be verified.' });
  }
});

module.exports = router;