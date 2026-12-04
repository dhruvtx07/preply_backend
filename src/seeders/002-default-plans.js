/**
 * Default plans + entitlements. Safe to re-run: plans are resolved by stable
 * code (never by id) and limits are upserted on (plan_id, feature, period).
 *
 * Dev:    npx sequelize-cli db:seed --seed 002-default-plans.js
 * Prod:   npm run seed:plans
 */
const planService = require('../services/plan.service');

const SEEDED_CODES = ['FREE', 'PRO', 'PREMIUM'];

module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.transaction(async (transaction) => {
      await planService.seedDefaultPlans({ transaction });
    });
  },

  async down(queryInterface) {
    const codes = SEEDED_CODES.map((code) => `'${code}'`).join(', ');
    await queryInterface.sequelize.query(
      `DELETE pl FROM \`plan_limits\` pl
         JOIN \`plans\` p ON p.\`id\` = pl.\`plan_id\`
        WHERE p.\`code\` IN (${codes})`,
    );
    // Keep plans that are referenced by subscriptions/orders (history safety).
    await queryInterface.sequelize.query(
      `DELETE p FROM \`plans\` p
         LEFT JOIN \`user_subscriptions\` s ON s.\`plan_id\` = p.\`id\`
         LEFT JOIN \`payment_orders\` o ON o.\`plan_id\` = p.\`id\`
        WHERE p.\`code\` IN (${codes}) AND s.\`id\` IS NULL AND o.\`id\` IS NULL`,
    );
  },
};
