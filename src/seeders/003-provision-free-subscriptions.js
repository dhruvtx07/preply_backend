/**
 * Backfill: every existing user without a current subscription gets the
 * default Free plan. Idempotent — safe to run repeatedly.
 *
 * Dev:  npx sequelize-cli db:seed --seed 003-provision-free-subscriptions.js
 * Prod: npm run provision:subscriptions
 */
const subscriptionService = require('../services/subscription.service');

module.exports = {
  async up() {
    const result = await subscriptionService.backfillSubscriptions();
    console.log(`🌱 Provisioned ${result.provisioned} Free subscription(s)`);
  },

  // Provisioning is additive; rolling it back would mean deleting billing
  // history, so this seeder intentionally has no destructive down step.
  async down() {},
};
