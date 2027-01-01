const { getDocument } = require('../firestore');
const { asDate } = require('../services/subscriptions');

async function requireMembership(request, response, next) {
  try {
    const userRef = getDocument('users', request.auth.sub);
    const user = await userRef.get();
    if (!user.exists) return response.status(401).json({ error: 'Account not found' });

    const subscriptionId = user.get('membership_current_subscription_id');
    const subscription = subscriptionId
      ? await getDocument('subscriptions', subscriptionId).get()
      : null;
    const record = subscription?.exists ? subscription.data() : null;
    const status = record?.status || user.get('membership_status');
    const expiry = asDate(record?.trial_ends_at || record?.current_period_end || user.get('membership_expires_at'));
    const belongsToMember = (!subscriptionId && !record) ||
      Boolean(record && Number(record.user_id) === Number(request.auth.sub));
    const canAccess = ['active', 'trialing', 'cancelled'].includes(status) &&
      belongsToMember &&
      expiry && expiry.getTime() > Date.now() &&
      (status !== 'cancelled' || record?.cancel_at_period_end === true ||
        user.get('membership_status') === 'cancelled');

    if (!canAccess) {
      return response.status(402).json({ error: 'An active membership is required to access this feature.' });
    }
    return next();
  } catch (error) {
    return next(error);
  }
}

module.exports = { requireMembership };
