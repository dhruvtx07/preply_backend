const { Router } = require('express');
const usageController = require('../controllers/usage.controller');
const { validate, validateQuery, validateParams } = require('../utils/validate');
const { requireAuth, requireActiveUser } = require('../middleware/auth');
const { usageLimiter } = require('../middleware/rate-limiter');

const buildUsageRoutes = () => {
  const router = Router();

  router.use(usageLimiter, requireAuth, requireActiveUser);

  router.get('/', usageController.summary);
  // Keep /history before /:feature so it is never captured as a feature name.
  router.get('/history', validateQuery('usageHistory'), usageController.history);
  router.get('/:feature/throttle', validateParams('featureParam'), usageController.throttle);
  router.get('/:feature', validateParams('featureParam'), usageController.feature);
  router.post('/consume', validate('usageConsume'), usageController.consume);

  return router;
};

module.exports = { buildUsageRoutes };
