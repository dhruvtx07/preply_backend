const subscriptionService = require('../services/subscription.service');
const paymentService = require('../services/payment.service');
const { ok } = require('../utils/response');
const { asyncHandler } = require('../utils/async-handler');

const userId = (req) => req.profile.id;

/** GET /subscriptions/current — active plan, term and entitlements. */
const current = asyncHandler(async (req, res) => {
  const data = await subscriptionService.getCurrentSubscription(userId(req));
  return ok(req, res, { message: 'Current subscription retrieved.', data });
});

/**
 * POST /subscriptions/checkout — creates a pending order. No plan is
 * activated here; activation happens only after a verified provider webhook.
 */
const checkout = asyncHandler(async (req, res) => {
  const requestKey = req.get('Idempotency-Key') || req.body.requestId;
  const data = await paymentService.createCheckout({
    userId: userId(req),
    planCode: req.body.planCode,
    checkoutKey: requestKey,
  });

  return ok(req, res, {
    status: data.replayed ? 200 : 201,
    message: data.replayed ? 'Checkout order already exists.' : 'Checkout order created. Complete payment to activate the plan.',
    data,
  });
});

/** POST /subscriptions/cancel — stops renewal at the end of the paid term. */
const cancel = asyncHandler(async (req, res) => {
  const subscription = await subscriptionService.cancelSubscription(userId(req));
  return ok(req, res, {
    message: 'Subscription will not renew. It remains active until the end of the current period.',
    data: { subscription },
  });
});

module.exports = { current, checkout, cancel };
