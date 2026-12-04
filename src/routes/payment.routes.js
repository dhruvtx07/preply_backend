const { Router } = require('express');
const paymentController = require('../controllers/payment.controller');
const { validate } = require('../utils/validate');

const buildPaymentRoutes = () => {
  const router = Router();

  // Provider-to-server webhook: no cookie auth, HMAC signature verification
  // happens inside payment.service against the raw request body.
  router.post('/webhook', validate('paymentWebhook'), paymentController.webhook);

  return router;
};

module.exports = { buildPaymentRoutes };
