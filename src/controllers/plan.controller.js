const planService = require('../services/plan.service');
const { ok } = require('../utils/response');
const { asyncHandler } = require('../utils/async-handler');

/** GET /plans — public catalogue of active plans and their entitlements. */
const list = asyncHandler(async (req, res) => {
  const plans = await planService.listPlans();
  return ok(req, res, { message: 'Plans retrieved.', data: { plans } });
});

module.exports = { list };
