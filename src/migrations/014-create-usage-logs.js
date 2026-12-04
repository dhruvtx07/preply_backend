/**
 * 014 — usage_logs (append-oriented activity ledger, not a session table)
 * user_id has no FK on purpose, mirroring error_logs: audit history survives
 * account deletion. Unique (user_id, request_key) is the idempotency guard.
 * Run: npx sequelize-cli db:migrate
 */
const { DataTypes, literal } = require('sequelize');

const USAGE_LOGS = {
  id: { type: DataTypes.BIGINT.UNSIGNED, primaryKey: true, autoIncrement: true },
  user_id: { type: DataTypes.BIGINT.UNSIGNED, allowNull: false },
  subscription_id: { type: DataTypes.BIGINT.UNSIGNED, allowNull: true },
  feature: { type: DataTypes.STRING(64), allowNull: false },
  quantity: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false },
  request_key: { type: DataTypes.STRING(128), allowNull: false },
  status: { type: DataTypes.ENUM('consumed', 'reversed', 'reversal', 'failed'), allowNull: false, defaultValue: 'consumed' },
  reversal_of_id: { type: DataTypes.BIGINT.UNSIGNED, allowNull: true },
  // Captured period identities allow a reversal to target the exact counters.
  daily_period_start: { type: DataTypes.DATEONLY, allowNull: true },
  monthly_period_start: { type: DataTypes.DATEONLY, allowNull: true },
  lifetime_period_start: { type: DataTypes.DATEONLY, allowNull: true },
  metadata: { type: DataTypes.JSON, allowNull: true },
  created_at: { type: DataTypes.DATE, allowNull: false, defaultValue: literal('CURRENT_TIMESTAMP') },
  updated_at: { type: DataTypes.DATE, allowNull: false, defaultValue: literal('CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP') },
};

module.exports = {
  async up(queryInterface) {
    await queryInterface.createTable('usage_logs', USAGE_LOGS);
    await queryInterface.addIndex('usage_logs', ['user_id', 'request_key'], {
      unique: true,
      name: 'uq_usage_log_idempotency',
    });
    await queryInterface.addIndex('usage_logs', ['user_id', 'created_at'], { name: 'idx_usage_logs_user_created' });
    await queryInterface.addIndex('usage_logs', ['user_id', 'feature', 'created_at'], { name: 'idx_usage_logs_user_feature_created' });
    await queryInterface.addIndex('usage_logs', ['reversal_of_id'], { name: 'idx_usage_logs_reversal' });
  },

  async down(queryInterface) {
    await queryInterface.dropTable('usage_logs');
  },
};
