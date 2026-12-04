const { sequelize } = require('../../config/database');
const mailService = require('../../services/mail.service');
const planService = require('../../services/plan.service');
const { PlanThrottleSetting } = require('../../models');

const MAIN_TABLES = ['interview_reports', 'email_tokens', 'refresh_tokens', 'oauth_accounts', 'users'];
const AUDIT_TABLES = ['users_audit', 'oauth_accounts_audit', 'refresh_tokens_audit', 'email_tokens_audit', 'ai_interaction_logs'];
// Child tables first (FK checks are disabled anyway, but the order documents intent).
const BILLING_TABLES = [
  'payment_events', 'payment_orders', 'usage_logs', 'usage_windows', 'usage_counters',
  'user_throttle_states', 'user_subscriptions', 'plan_throttle_settings', 'plan_limits', 'plans',
];
const TABLES = [...BILLING_TABLES, ...AUDIT_TABLES, ...MAIN_TABLES];

/** Truncates every table, reseeds plans + clears captured mails for a clean slate. */
const resetDatabase = async () => {
  await sequelize.query('SET FOREIGN_KEY_CHECKS = 0');
  for (const table of TABLES) await sequelize.query(`TRUNCATE TABLE ${table}`);
  await sequelize.query('SET FOREIGN_KEY_CHECKS = 1');
  await planService.seedDefaultPlans();
  mailService.sentMails.length = 0;
};

/**
 * Quota-focused suites need to exercise daily/monthly enforcement without
 * tripping the progressive cooldown. Throttle-specific suites leave it on.
 */
const disableThrottling = async () => {
  await PlanThrottleSetting.update({ enabled: false }, { where: {} });
};

module.exports = { resetDatabase, disableThrottling, TABLES };
