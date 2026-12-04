const usageService = require('../services/usage.service');
const throttleService = require('../services/throttle.service');
const { config } = require('../config/env');
const { ok } = require('../utils/response');
const { asyncHandler } = require('../utils/async-handler');
const { forbidden } = require('../utils/error');

const userId = (req) => req.profile.id;

/** GET /usage — full current summary for the authenticated user. */
const summary = asyncHandler(async (req, res) => {
  const data = await usageService.getUsageSummary(userId(req));
  return ok(req, res, { message: 'Usage summary retrieved.', data });
});

/** GET /usage/:feature — one feature's current periods. */
const feature = asyncHandler(async (req, res) => {
  const data = await usageService.getFeatureUsage(userId(req), req.validatedParams.feature);
  return ok(req, res, { message: 'Feature usage retrieved.', data });
});

/** GET /usage/:feature/throttle — current progressive cooldown state. */
const throttle = asyncHandler(async (req, res) => {
  const data = await throttleService.getThrottleStatus(userId(req), req.validatedParams.feature);
  return ok(req, res, { message: 'Throttle status retrieved.', data });
});

/** GET /usage/history — paginated activity ledger. */
const history = asyncHandler(async (req, res) => {
  const data = await usageService.getUsageHistory(userId(req), req.validatedQuery);
  return ok(req, res, { message: 'Usage history retrieved.', data });
});

/**
 * POST /usage/consume — central consumption seam. Server-side features should
 * call usageService.consumeUsage directly instead of making an internal HTTP
 * request; this route exists for client-executed features and integration.
 * It only ever touches the authenticated user's own quota.
 */
const consume = asyncHandler(async (req, res) => {
  if (!config.usage.directConsumeEnabled) {
    throw forbidden('DIRECT_CONSUME_DISABLED', 'Direct usage consumption is disabled. Integrate the usage service in the feature endpoint.');
  }

  const requestKey = req.get('Idempotency-Key') || req.body.requestId;
  const result = await usageService.consumeUsage({
    userId: userId(req),
    feature: req.body.feature,
    quantity: req.body.quantity,
    requestKey,
  });

  return ok(req, res, {
    message: result.replayed ? 'Usage already recorded for this request.' : 'Usage recorded.',
    data: result,
  });
});

module.exports = { summary, feature, throttle, history, consume };
