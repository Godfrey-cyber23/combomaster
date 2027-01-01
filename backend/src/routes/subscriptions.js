const crypto = require('node:crypto');
const express = require('express');
const { getDocument, getFirestore, listDocuments } = require('../firestore');
const { requireAuth, requireRole } = require('../middleware/auth');
const { notifyAdminsSafely, notifyUserSafely } = require('../services/notifications');
const {
  asDate,
  ensureDefaultPlans,
  getCurrentSubscription
} = require('../services/subscriptions');

const router = express.Router();
const clientAuth = [requireAuth, requireRole('client')];

function normalize(row) {
  if (!row || typeof row !== 'object') return row;
  return Object.fromEntries(Object.entries(row).map(([key, value]) => [
    key,
    value && typeof value.toDate === 'function' ? value.toDate().toISOString()
      : value instanceof Date ? value.toISOString() : value
  ]));
}

router.get('/plans', async (_request, response) => {
  await ensureDefaultPlans();
  const plans = await listDocuments('subscription_plans', { limit: 500 });
  const activePlans = plans
    .filter((plan) => plan.is_active === true)
    .sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
  response.setHeader('Cache-Control', 'public, max-age=30');
  response.json({ plans: activePlans });
});

router.get('/me', ...clientAuth, async (request, response) => {
  const subscription = await getCurrentSubscription(request.auth.sub);
  response.setHeader('Cache-Control', 'no-store');
  response.json({ subscription: normalize(subscription) });
});

router.post('/trial', ...clientAuth, async (request, response) => {
  const planId = typeof request.body.plan_id === 'string' ? request.body.plan_id.trim() : '';
  if (!/^[a-z0-9][a-z0-9_-]{0,59}$/.test(planId)) {
    return response.status(400).json({ error: 'Choose a valid subscription plan.' });
  }

  const db = getFirestore();
  const userId = Number(request.auth.sub);
  const userRef = getDocument('users', userId);
  const planRef = getDocument('subscription_plans', planId);
  const subscriptionRef = getDocument('subscriptions', crypto.randomUUID());
  const now = new Date();

  const result = await db.runTransaction(async (transaction) => {
    const [userSnapshot, planSnapshot] = await Promise.all([
      transaction.get(userRef),
      transaction.get(planRef)
    ]);
    if (!userSnapshot.exists || userSnapshot.get('role') !== 'client') return { error: 'Account not found.', status: 404 };
    if (userSnapshot.get('deletion_status') === 'pending') {
      return { error: 'Account deletion is being processed.', status: 410 };
    }
    if (!planSnapshot.exists || planSnapshot.get('is_active') !== true) return { error: 'This plan is unavailable.', status: 404 };
    const user = userSnapshot.data();
    if (user.subscription_pending_payment_id) {
      return { error: 'Complete or cancel your pending checkout before starting a trial.', status: 409 };
    }
    if (user.trial_claimed_at) return { error: 'Your free trial has already been used.', status: 409 };
    if (['active', 'trialing'].includes(user.membership_status) &&
        asDate(user.membership_expires_at)?.getTime() > now.getTime()) {
      return { error: 'An active membership already exists.', status: 409 };
    }

    const plan = planSnapshot.data();
    if (plan.trial_eligible !== true) return { error: 'This plan is not eligible for a free trial.', status: 400 };
    const trialEnds = new Date(now.getTime() + Number(plan.trial_days || 7) * 86_400_000);
    const subscription = {
      id: subscriptionRef.id,
      user_id: userId,
      member_name: user.name || '',
      member_email: user.email || '',
      plan_id: planId,
      plan_name: plan.name,
      billing_period: null,
      amount: 0,
      currency: plan.currency || 'ZMW',
      status: 'trialing',
      started_at: now,
      trial_started_at: now,
      trial_ends_at: trialEnds,
      current_period_start: now,
      current_period_end: trialEnds,
      cancel_at_period_end: false,
      source: 'trial',
      created_at: now,
      updated_at: now
    };
    transaction.create(subscriptionRef, subscription);
    transaction.set(userRef, {
      trial_claimed_at: now,
      membership_status: 'trialing',
      membership_plan: planId,
      membership_current_subscription_id: subscriptionRef.id,
      membership_started_at: now,
      membership_expires_at: trialEnds,
      updated_at: now
    }, { merge: true });
    return { subscription };
  });

  if (result.error) return response.status(result.status).json({ error: result.error });
  await Promise.all([
    notifyUserSafely({
      role: 'client',
      userId,
      eventKey: `subscription:${result.subscription.id}:trial-started`,
      type: 'subscription',
      category: 'payments',
      title: 'Membership trial started',
      message: `Your ${result.subscription.plan_name} trial is active.`,
      navigateTo: 'payments',
      essential: true
    }),
    notifyAdminsSafely({
      eventKey: `subscription:${result.subscription.id}:trial-started`,
      type: 'subscription',
      category: 'payments',
      title: 'New membership trial',
      message: 'A member started a subscription trial.',
      navigateTo: 'subscriptions',
      essential: true
    })
  ]);
  response.status(201).json({
    subscription: normalize(result.subscription),
    message: 'Your free trial has started.'
  });
});

router.post('/cancel', ...clientAuth, async (request, response) => {
  const userId = Number(request.auth.sub);
  const userRef = getDocument('users', userId);
  const userSnapshot = await userRef.get();
  if (!userSnapshot.exists) return response.status(404).json({ error: 'Account not found.' });
  const currentId = userSnapshot.get('membership_current_subscription_id');
  const existing = currentId
    ? await getDocument('subscriptions', currentId).get()
    : null;
  let subscriptionRef = existing?.exists
    ? getDocument('subscriptions', existing.id)
    : null;
  if (!subscriptionRef) {
    const fallback = await getCurrentSubscription(userId);
    const expiry = fallback && asDate(fallback.trial_ends_at || fallback.current_period_end);
    if (!fallback || !['active', 'trialing', 'past_due'].includes(fallback.status) ||
        (expiry && expiry.getTime() <= Date.now())) {
      return response.status(404).json({ error: 'No active subscription to cancel.' });
    }
    subscriptionRef = getDocument('subscriptions', fallback.id);
  }
  const ref = subscriptionRef;
  const now = new Date();
  const result = await getFirestore().runTransaction(async (transaction) => {
    const [user, subscription] = await Promise.all([
      transaction.get(userRef),
      transaction.get(ref)
    ]);
    if (!user.exists || !subscription.exists || Number(subscription.get('user_id')) !== userId) {
      return { error: 'Subscription not found.', status: 404 };
    }
    const data = subscription.data();
    if (!['active', 'trialing', 'past_due'].includes(data.status)) {
      return { error: 'This subscription cannot be cancelled.', status: 409 };
    }
    const periodEnd = asDate(data.trial_ends_at || data.current_period_end) || now;
    const updates = {
      status: 'cancelled',
      cancel_at_period_end: true,
      cancelled_at: now,
      current_period_end: periodEnd,
      updated_at: now
    };
    transaction.update(ref, updates);
    transaction.set(userRef, {
      membership_status: 'cancelled',
      membership_expires_at: updates.current_period_end,
      updated_at: now
    }, { merge: true });
    return { subscription: { id: ref.id, ...data, ...updates } };
  });
  if (result.error) return response.status(result.status).json({ error: result.error });
  await Promise.all([
    notifyUserSafely({
      role: 'client',
      userId,
      eventKey: `subscription:${result.subscription.id}:cancelled`,
      type: 'subscription',
      category: 'payments',
      title: 'Membership cancellation scheduled',
      message: 'Your access remains available until the current trial or paid period ends.',
      navigateTo: 'payments',
      essential: true
    }),
    notifyAdminsSafely({
      eventKey: `subscription:${result.subscription.id}:cancelled`,
      type: 'subscription',
      category: 'payments',
      title: 'Membership cancellation scheduled',
      message: 'A member scheduled a subscription cancellation.',
      navigateTo: 'subscriptions',
      essential: true
    })
  ]);
  response.json({
    subscription: normalize(result.subscription),
    message: result.subscription.source === 'trial'
      ? 'Your trial is cancelled. Access remains available until its expiry, and no payment will be taken.'
      : 'Cancellation scheduled. Your membership remains available through the paid period.'
  });
});

module.exports = router;
