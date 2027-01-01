const crypto = require('node:crypto');
const { getCollection, getDocument, getFirestore, listDocuments } = require('../firestore');
const { notifyAdminsSafely, notifyUserSafely } = require('./notifications');

const BILLING_PERIODS = Object.freeze({
  monthly: 1,
  quarterly: 3,
  yearly: 12
});

const DEFAULT_PLANS = [
  {
    id: 'starter',
    name: 'Starter',
    description: 'Basic training for members who prefer to train independently.',
    currency: 'ZMW',
    prices: { monthly: 350, quarterly: 945, yearly: 3360 },
    features: [
      'Full gym access, 7 days a week',
      'Standard workout plans (gym & home)',
      'General fitness tips',
      'General nutrition education',
      'Basic progress tracking',
      'Locker rooms & showers'
    ],
    trial_eligible: true,
    trial_days: 7,
    is_active: true,
    created_at: new Date(),
    updated_at: new Date()
  },
  {
    id: 'premium',
    name: 'Premium',
    description: 'Personalised guidance for your transformation.',
    currency: 'ZMW',
    prices: { monthly: 475, quarterly: 1280, yearly: 4560 },
    features: [
      'Everything in Starter',
      'Personalised workout plan',
      'Personalised meal plan',
      'Monthly progress assessment',
      'Regular online check-ins',
      'Fat-loss & muscle-building guidance',
      'Priority access to fitness challenges'
    ],
    trial_eligible: true,
    trial_days: 7,
    is_active: true,
    created_at: new Date(),
    updated_at: new Date()
  },
  {
    id: 'elite',
    name: 'Elite',
    description: 'Full coaching and priority support.',
    currency: 'ZMW',
    prices: { monthly: 600, quarterly: 1620, yearly: 5760 },
    features: [
      'Everything in Premium',
      'Weekly 1-on-1 personal coaching sessions',
      'Weekly progress reviews',
      'Advanced workout adjustments',
      'Nutrition-plan adjustments',
      'Direct coach support',
      'Priority booking for training sessions',
      'Exclusive challenges & member benefits'
    ],
    trial_eligible: true,
    trial_days: 7,
    is_active: true,
    created_at: new Date(),
    updated_at: new Date()
  }
];

function addBillingPeriod(start, period) {
  const end = new Date(start);
  const month = end.getUTCMonth();
  const day = end.getUTCDate();
  end.setUTCDate(1);
  end.setUTCMonth(month + BILLING_PERIODS[period]);
  const lastDay = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() + 1, 0)).getUTCDate();
  end.setUTCDate(Math.min(day, lastDay));
  return end;
}

function asDate(value) {
  if (!value) return null;
  if (value instanceof Date) return value;
  if (typeof value.toDate === 'function') return value.toDate();
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

async function ensureDefaultPlans() {
  const db = getFirestore();
  const markerRef = getDocument('_system', 'subscription_plans_seeded');
  await db.runTransaction(async (transaction) => {
    const planRefs = DEFAULT_PLANS.map((plan) => getDocument('subscription_plans', plan.id));
    const [marker, ...existingPlans] = await Promise.all([
      transaction.get(markerRef),
      ...planRefs.map((ref) => transaction.get(ref))
    ]);
    if (marker.exists) return;
    for (let index = 0; index < DEFAULT_PLANS.length; index += 1) {
      if (!existingPlans[index].exists) transaction.create(planRefs[index], DEFAULT_PLANS[index]);
    }
    transaction.create(markerRef, { initialized_at: new Date() });
  });
}

async function getPlan(planId) {
  const snapshot = await getDocument('subscription_plans', planId).get();
  return snapshot.exists ? { id: snapshot.id, ...snapshot.data() } : null;
}

async function getCurrentSubscription(userId) {
  const rows = await listDocuments('subscriptions', {
    filters: [['user_id', '==', Number(userId)]],
    orderBy: [['created_at', 'desc']],
    limit: 100
  });
  const now = Date.now();
  const expired = rows.filter((row) =>
    (['active', 'trialing', 'past_due'].includes(row.status) ||
      (row.status === 'cancelled' && row.cancel_at_period_end === true)) &&
    asDate(row.trial_ends_at || row.current_period_end || row.ends_at)?.getTime() <= now
  );
  await Promise.all(expired.map(async (row) => {
    const subscriptionRef = getDocument('subscriptions', row.id);
    const userRef = getDocument('users', userId);
    const markedExpired = await getFirestore().runTransaction(async (transaction) => {
      const [subscription, user] = await Promise.all([
        transaction.get(subscriptionRef),
        transaction.get(userRef)
      ]);
      if (!subscription.exists || !user.exists ||
        !['active', 'trialing', 'past_due', 'cancelled'].includes(subscription.get('status'))) return false;
      if (subscription.get('status') === 'cancelled' &&
          subscription.get('cancel_at_period_end') !== true) return false;
      const expiry = asDate(subscription.get('trial_ends_at') ||
        subscription.get('current_period_end') || subscription.get('ends_at'));
      if (!expiry || expiry.getTime() > Date.now()) return false;
      transaction.update(subscriptionRef, { status: 'expired', updated_at: new Date() });
      if (user.get('membership_current_subscription_id') === String(row.id)) {
        transaction.set(userRef, { membership_status: 'expired', updated_at: new Date() }, { merge: true });
      }
      return true;
    });
    if (markedExpired) {
      row.status = 'expired';
      await Promise.all([
        notifyUserSafely({
          role: 'client',
          userId: Number(userId),
          eventKey: `subscription:${row.id}:expired`,
          type: 'subscription',
          category: 'payments',
          title: 'Membership period ended',
          message: 'Your membership period has ended. Member-only features may be unavailable until you renew.',
          navigateTo: 'payments',
          essential: true
        }),
        notifyAdminsSafely({
          eventKey: `subscription:${row.id}:expired`,
          type: 'subscription',
          category: 'payments',
          title: 'Membership expired',
          message: 'A member subscription period ended.',
          navigateTo: 'subscriptions',
          essential: true
        })
      ]);
    }
  }));
  const expiringSoon = rows.filter((row) => {
    if (!['active', 'trialing', 'past_due', 'cancelled'].includes(row.status)) return false;
    if (row.status === 'cancelled' && row.cancel_at_period_end !== true) return false;
    const expiry = asDate(row.trial_ends_at || row.current_period_end || row.ends_at);
    return expiry && expiry.getTime() > now && expiry.getTime() <= now + 3 * 86_400_000;
  });
  await Promise.all(expiringSoon.map((row) => notifyUserSafely({
    role: 'client',
    userId: Number(userId),
    eventKey: `subscription:${row.id}:expiring-soon`,
    type: 'subscription',
    category: 'payments',
    title: 'Membership ending soon',
    message: 'Your membership period ends within three days. Check Payments to review your options.',
    navigateTo: 'payments',
    essential: true
  })));
  return rows.find((row) => {
    if (!['active', 'trialing', 'past_due', 'cancelled'].includes(row.status)) return false;
    const expiry = asDate(row.trial_ends_at || row.current_period_end || row.ends_at);
    return expiry && expiry.getTime() > now;
  }) || rows[0] || null;
}

function validatePlan(body, { creating = false } = {}) {
  const id = String(body.id || '').trim().toLowerCase();
  const name = String(body.name || '').trim();
  const description = String(body.description || '').trim();
  const currency = String(body.currency || 'ZMW').trim().toUpperCase();
  const prices = body.prices;
  const features = body.features;
  const trialDays = Number(body.trial_days);
  if ((creating && !/^[a-z0-9][a-z0-9_-]{0,59}$/.test(id)) ||
      (!creating && body.id !== undefined) ||
      !name || name.length > 120 || description.length > 1000 ||
      currency !== 'ZMW' || !prices || typeof prices !== 'object' || Array.isArray(prices) ||
      !Array.isArray(features) || features.length > 40 ||
      !Number.isInteger(trialDays) || trialDays < 1 || trialDays > 30 ||
      !['monthly', 'quarterly', 'yearly'].every((period) =>
        Number.isFinite(Number(prices[period])) && Number(prices[period]) > 0 && Number(prices[period]) <= 1000000
      ) ||
      features.some((feature) => typeof feature !== 'string' || !feature.trim() || feature.trim().length > 240) ||
      (body.trial_eligible !== undefined && typeof body.trial_eligible !== 'boolean') ||
      (body.is_active !== undefined && typeof body.is_active !== 'boolean')) {
    return { error: 'Enter a valid plan name, description, ZMW prices for all billing periods, features, and trial settings.' };
  }
  return {
    value: {
      ...(creating ? { id } : {}),
      name,
      description,
      currency,
      prices: Object.fromEntries(Object.keys(BILLING_PERIODS).map((period) => [
        period, Math.round(Number(prices[period]) * 100) / 100
      ])),
      features: features.map((feature) => feature.trim()),
      trial_eligible: body.trial_eligible === true,
      trial_days: trialDays,
      is_active: body.is_active !== false
    }
  };
}

async function createSubscriptionFromPayment(reference, flutterwaveTransaction) {
  const paymentRef = getDocument('subscription_payments', reference);
  const db = getFirestore();
  const now = new Date();
  return db.runTransaction(async (transaction) => {
    const payment = await transaction.get(paymentRef);
    if (!payment.exists) return 'not_found';
    const paymentData = payment.data();
    if (paymentData.status === 'successful') return 'successful';
    if (!['pending', 'abandoned'].includes(paymentData.status)) return paymentData.status || 'pending';
    if (paymentData.status === 'failed') return 'failed';

    if (paymentData.account_deleted || paymentData.user_id == null) {
      transaction.update(paymentRef, {
        status: 'successful',
        account_deleted: true,
        flutterwave_transaction_id: String(flutterwaveTransaction.id),
        verified_at: now,
        updated_at: now
      });
      return 'account_deleted';
    }

    const userRef = getDocument('users', paymentData.user_id);
    const subscriptionRef = getDocument('subscriptions', crypto.randomUUID());
    const userSnapshot = await transaction.get(userRef);
    if (userSnapshot.exists && userSnapshot.get('role') === 'client' &&
        userSnapshot.get('deletion_status') === 'pending') {
      transaction.update(paymentRef, {
        status: 'successful',
        account_deleted: true,
        flutterwave_transaction_id: String(flutterwaveTransaction.id),
        verified_at: now,
        updated_at: now
      });
      return 'account_deleted';
    }
    if (!userSnapshot.exists || userSnapshot.get('role') !== 'client') {
      transaction.update(paymentRef, {
        status: 'review',
        updated_at: now,
        failure_reason: 'account_unavailable',
        flutterwave_transaction_id: String(flutterwaveTransaction.id),
        verified_at: now
      });
      return 'review';
    }

    const user = userSnapshot.data();
    const currentSubscriptionId = user.membership_current_subscription_id;
    const currentSubscriptionRef = currentSubscriptionId
      ? getDocument('subscriptions', currentSubscriptionId)
      : null;
    const currentSubscription = currentSubscriptionRef
      ? await transaction.get(currentSubscriptionRef)
      : null;
    const currentStatus = currentSubscription?.exists
      ? currentSubscription.get('status') : user.membership_status;
    const currentExpiry = currentSubscription?.exists
      ? asDate(currentSubscription.get('trial_ends_at') || currentSubscription.get('current_period_end'))
      : asDate(user.membership_expires_at);
    if (['active', 'trialing', 'cancelled'].includes(currentStatus) &&
        currentExpiry && currentExpiry.getTime() > now.getTime()) {
      transaction.update(paymentRef, {
        status: 'review',
        failure_reason: 'membership_became_active_before_payment_verification',
        flutterwave_transaction_id: String(flutterwaveTransaction.id),
        verified_at: now,
        updated_at: now
      });
      if (user.subscription_pending_payment_id === reference) {
        transaction.set(userRef, { subscription_pending_payment_id: null, updated_at: now }, { merge: true });
      }
      return 'review';
    }

    const periodEnd = addBillingPeriod(now, paymentData.billing_period);
    const subscription = {
      id: subscriptionRef.id,
      user_id: Number(paymentData.user_id),
      member_name: user.name || '',
      member_email: user.email || '',
      plan_id: paymentData.plan_id,
      plan_name: paymentData.plan_name,
      billing_period: paymentData.billing_period,
      amount: Number(paymentData.amount),
      currency: paymentData.currency,
      payment_method: flutterwaveTransaction.payment_type || 'flutterwave',
      payment_reference: reference,
      flutterwave_transaction_id: String(flutterwaveTransaction.id),
      status: 'active',
      started_at: now,
      current_period_start: now,
      current_period_end: periodEnd,
      cancel_at_period_end: false,
      source: 'flutterwave',
      created_at: now,
      updated_at: now
    };

    transaction.update(paymentRef, {
      status: 'successful',
      flutterwave_transaction_id: String(flutterwaveTransaction.id),
      verified_at: now,
      updated_at: now
    });
    transaction.create(subscriptionRef, subscription);
    const userUpdates = {
      membership_status: 'active',
      membership_plan: paymentData.plan_id,
      membership_current_subscription_id: subscriptionRef.id,
      membership_started_at: now,
      membership_renewed_at: now,
      membership_expires_at: periodEnd,
      updated_at: now
    };
    if (user.subscription_pending_payment_id === reference) {
      userUpdates.subscription_pending_payment_id = null;
    }
    transaction.set(userRef, userUpdates, { merge: true });
    return 'successful';
  });
}

module.exports = {
  BILLING_PERIODS,
  DEFAULT_PLANS,
  addBillingPeriod,
  asDate,
  createSubscriptionFromPayment,
  ensureDefaultPlans,
  getCurrentSubscription,
  getPlan,
  validatePlan
};
