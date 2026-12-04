const { Router } = require('express');
const healthController = require('../controllers/health.controller');

/**
 * Public, unauthenticated routes — safe for load balancers, uptime probes
 * and curl. Deliberately no rate limiter here: monitoring hitting /health
 * must never be throttled into false alarms.
 */
const buildHealthRoutes = () => {
  const router = Router();

  router.get('/', healthController.checkServer); // server status
  router.get('/db', healthController.checkDatabase); // DB connection status

  return router;
};

module.exports = { buildHealthRoutes };
