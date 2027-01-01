function asDate(value) {
  if (!value) return null;
  const date = value instanceof Date
    ? value
    : typeof value.toDate === 'function'
      ? value.toDate()
      : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function providerMandateNeedsCancellation(subscription) {
  const mandateId = subscription.flutterwave_subscription_id ||
    subscription.provider_subscription_id || subscription.payment_plan_id || subscription.mandate_id;
  const providerStatus = String(subscription.provider_subscription_status ||
    subscription.provider_cancellation_status ||
    subscription.recurring_cancellation_status || '').toLowerCase();
  return Boolean(mandateId) && !['cancelled', 'canceled', 'completed'].includes(providerStatus);
}

function evaluateAccountDeletionRequirements(user, subscriptions, pendingPayment, now = Date.now()) {
  const currentSubscriptions = subscriptions.filter((subscription) => {
    const status = String(subscription.status || '').toLowerCase();
    const end = asDate(subscription.trial_ends_at || subscription.current_period_end || subscription.ends_at);
    return ['active', 'trialing', 'past_due', 'cancelled'].includes(status) &&
      (!end || end.getTime() > now);
  });
  const activeSubscription = currentSubscriptions.find((subscription) =>
    ['active', 'trialing', 'past_due'].includes(String(subscription.status || '').toLowerCase())
  ) || null;
  const scheduledCancellation = currentSubscriptions.find((subscription) =>
    String(subscription.status || '').toLowerCase() === 'cancelled' &&
    subscription.cancel_at_period_end === true
  ) || null;
  const providerMandate = subscriptions.find(providerMandateNeedsCancellation) || null;
  const membership = activeSubscription || scheduledCancellation;
  const periodEnd = membership && asDate(
    membership.trial_ends_at || membership.current_period_end || membership.ends_at
  );
  const providerMandateRequired = Boolean(providerMandate);

  return {
    method: user.firebase_uid ? 'firebase' : 'password',
    membership: membership ? {
      status: membership.status,
      plan_name: String(membership.plan_name || ''),
      period_ends_at: periodEnd ? periodEnd.toISOString() : null,
      cancellation_scheduled: String(membership.status || '').toLowerCase() === 'cancelled' &&
        membership.cancel_at_period_end === true
    } : null,
    active_subscription: Boolean(activeSubscription),
    pending_payment: Boolean(pendingPayment),
    provider_mandate_requires_manual_cancellation: providerMandateRequired,
    provider_recurring_cancellation_supported: false,
    can_delete: !activeSubscription && !pendingPayment && !providerMandateRequired
  };
}

function accountDeletionBlocker(requirements) {
  if (requirements.active_subscription) {
    return {
      code: 'active_subscription',
      error: 'Cancel your active membership from Payments before requesting account deletion.'
    };
  }
  if (requirements.pending_payment) {
    return {
      code: 'pending_payment',
      error: 'A membership payment is still pending. Wait for it to complete or expire before deleting your account.'
    };
  }
  if (requirements.provider_mandate_requires_manual_cancellation) {
    return {
      code: 'provider_cancellation_required',
      error: 'A recurring payment arrangement needs to be cancelled and confirmed with its provider before account deletion.'
    };
  }
  return null;
}

module.exports = {
  accountDeletionBlocker,
  evaluateAccountDeletionRequirements
};
