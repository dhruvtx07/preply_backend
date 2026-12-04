const { Router } = require('express');
const subscriptionController = require('../controllers/subscription.controller');
const { validate } = require('../utils/validate');
const { requireAuth, requireActiveUser } = require('../middleware/auth');
const { usageLimiter } = require('../middleware/rate-limiter');

const buildSubscriptionRoutes = () => {
  const router = Router();

  router.use(usageLimiter, requireAuth, requireActiveUser);

  router.get('/current', subscriptionController.current);
  router.post('/checkout', validate('checkout'), subscriptionController.checkout);
  router.post('/cancel', subscriptionController.cancel);

  return router;
};

module.exports = { buildSubscriptionRoutes };
