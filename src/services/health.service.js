const { sequelize } = require('../config/database');
const { config } = require('../config/env');
const { ApiError } = require('../utils/error');
const { name, version } = require('../../package.json');

/**
 * Server liveness data — no I/O, no DB touch. Always "up" while the
 * process can answer at all.
 */
const getServerHealth = () => ({
  service: name,
  version,
  env: config.env,
  status: 'up',
  uptimeSeconds: Math.floor(process.uptime()),
});

/**
 * Database connectivity. Resolves with health data, or throws a 503
 * ApiError (details carry the probe info) so the central errorHandler
 * produces the response, writes the error_logs row and sends the alert.
 */
const getDatabaseHealth = async () => {
  const startedAt = Date.now();
  try {
    await sequelize.authenticate();

    return {
      status: 'up',
      connected: true,
      database: config.db.name,
      host: config.db.host,
      latencyMs: Date.now() - startedAt,
    };
  } catch (error) {
    throw new ApiError(503, 'DB_UNAVAILABLE', 'Database is not reachable', {
      status: 'down',
      connected: false,
      database: config.db.name,
      host: config.db.host,
      latencyMs: Date.now() - startedAt,
      error: error.message || error.name || 'Unknown database error',
    });
  }
};

module.exports = { getServerHealth, getDatabaseHealth };
