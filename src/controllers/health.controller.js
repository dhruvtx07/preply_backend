const healthService = require('../services/health.service');
const { ok } = require('../utils/response');
const { asyncHandler } = require('../utils/async-handler');

/** GET /health — server status. */
const checkServer = (req, res) =>
  ok(req, res, { message: 'Server is up', data: healthService.getServerHealth() });

/** GET /health/db — DB status. Service throws 503 ApiError → central errorHandler. */
const checkDatabase = asyncHandler(async (req, res) => {
  const data = await healthService.getDatabaseHealth();
  return ok(req, res, { message: 'Database is connected', data });
});

module.exports = { checkServer, checkDatabase };
