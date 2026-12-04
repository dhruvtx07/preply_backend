/**
 * Production-safe provisioning:
 *   1. Upsert the baseline plan catalogue and limits.
 *   2. Give every user without a current subscription the default Free plan.
 *
 * Usage: npm run provision:subscriptions
 */
const { sequelize } = require('../src/config/database');
const { logger } = require('../src/utils/logger');
const planService = require('../src/services/plan.service');
const subscriptionService = require('../src/services/subscription.service');

const run = async () => {
  try {
    await sequelize.authenticate();
    const plans = await planService.seedDefaultPlans();
    const result = await subscriptionService.backfillSubscriptions();
    logger.info(`✅ Plans ready (${plans.created} created, ${plans.updated} updated); ${result.provisioned} Free subscriptions provisioned`);
    process.exitCode = 0;
  } catch (error) {
    logger.error(`❌ Provisioning failed: ${error.stack || error.message}`);
    process.exitCode = 1;
  } finally {
    await sequelize.close();
  }
};

run();
