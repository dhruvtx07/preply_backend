/**
 * Progressive-throttle baseline. Safe to re-run: rows are upserted on
 * (plan_id, feature). `002-default-plans` already calls the same helper, so
 * this seeder exists for environments that want to (re)apply throttle config
 * without touching plan catalogue values.
 *
 * Dev:  npx sequelize-cli db:seed --seed 004-default-throttle-settings.js
 * Prod: npm run seed:throttle
 */
const planService = require('../services/plan.service');

module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.transaction(async (transaction) => {
      await planService.seedDefaultThrottleSettings({ transaction });
    });
  },

  async down(queryInterface) {
    // Only remove the baseline FREE rows; admin-created throttle settings for
    // other plans are intentionally left untouched.
    await queryInterface.sequelize.query(
      `DELETE pts FROM \`plan_throttle_settings\` pts
         JOIN \`plans\` p ON p.\`id\` = pts.\`plan_id\`
        WHERE p.\`code\` = 'FREE'`,
    );
  },
};
