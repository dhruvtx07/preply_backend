const { Router } = require('express');
const planController = require('../controllers/plan.controller');
const { usageLimiter } = require('../middleware/rate-limiter');

const buildPlanRoutes = () => {
  const router = Router();
  // Public catalogue: pricing pages need it before login.
  router.get('/', usageLimiter, planController.list);
  return router;
};

module.exports = { buildPlanRoutes };
