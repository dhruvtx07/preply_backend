const { Router } = require('express');
const { buildAuthRoutes, buildOauthRoutes } = require('./auth.routes');
const { buildHealthRoutes } = require('./health.routes');
const { buildUsageRoutes } = require('./usage.routes');
const { buildPlanRoutes } = require('./plan.routes');
const { buildSubscriptionRoutes } = require('./subscription.routes');
const { buildPaymentRoutes } = require('./payment.routes');
const { buildInterviewRoutes } = require('./interview.routes');

const buildApiRouter = () => {
  const router = Router();
  router.use('/health', buildHealthRoutes()); // public — no auth guard
  router.use('/auth', buildAuthRoutes());
  router.use('/oauth', buildOauthRoutes());
  router.use('/plans', buildPlanRoutes()); // public catalogue
  router.use('/usage', buildUsageRoutes()); // authenticated
  router.use('/subscriptions', buildSubscriptionRoutes()); // authenticated
  router.use('/payments', buildPaymentRoutes()); // signature-verified webhook
  router.use('/interview', buildInterviewRoutes()); // authenticated, billable
  return router;
};

module.exports = { buildApiRouter };
