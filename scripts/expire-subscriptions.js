/**
 * Optional lifecycle task: marks subscriptions past their ends_at as expired
 * and assigns the Free fallback. Quota counters do NOT need a reset job.
 *
 * Usage: npm run expire:subscriptions
 */
const { sequelize } = require('../src/config/database');
const { logger } = require('../src/utils/logger');
const subscriptionService = require('../src/services/subscription.service');

const run = async () => {
  try {
    await sequelize.authenticate();
    const result = await subscriptionService.expireDueSubscriptions();
    logger.info(`✅ Expired ${result.expired} due subscription(s); Free fallback ensured`);
    process.exitCode = 0;
  } catch (error) {
    logger.error(`❌ Expiration task failed: ${error.stack || error.message}`);
    process.exitCode = 1;
  } finally {
    await sequelize.close();
  }
};

run();
