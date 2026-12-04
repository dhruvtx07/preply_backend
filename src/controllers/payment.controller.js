const paymentService = require('../services/payment.service');
const { ok } = require('../utils/response');
const { asyncHandler } = require('../utils/async-handler');

/**
 * POST /payments/webhook — provider-to-server only.
 * The HMAC signature is verified against the raw body before anything is read.
 */
const webhook = asyncHandler(async (req, res) => {
  const result = await paymentService.processWebhook({
    rawBody: req.rawBody,
    signature: req.get('X-Payment-Signature'),
    payload: req.body,
  });

  return ok(req, res, {
    message: result.duplicate ? 'Payment event already processed.' : 'Payment event processed.',
    data: result,
  });
});

module.exports = { webhook };
