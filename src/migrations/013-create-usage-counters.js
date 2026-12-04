/**
 * 013 — usage_counters (aggregate per user/feature/period/period_start)
 * A new calendar day/month simply creates a new counter row — no reset cron.
 * Run: npx sequelize-cli db:migrate
 */
const { DataTypes, literal } = require('sequelize');

const USAGE_COUNTERS = {
  id: { type: DataTypes.BIGINT.UNSIGNED, primaryKey: true, autoIncrement: true },
  user_id: {
    type: DataTypes.BIGINT.UNSIGNED,
    allowNull: false,
    references: { model: 'users', key: 'id' },
    onDelete: 'CASCADE',
  },
  feature: { type: DataTypes.STRING(64), allowNull: false },
  period: { type: DataTypes.ENUM('daily', 'monthly', 'lifetime'), allowNull: false },
  period_start: { type: DataTypes.DATEONLY, allowNull: false },
  used: { type: DataTypes.BIGINT.UNSIGNED, allowNull: false, defaultValue: 0 },
  created_at: { type: DataTypes.DATE, allowNull: false, defaultValue: literal('CURRENT_TIMESTAMP') },
  updated_at: { type: DataTypes.DATE, allowNull: false, defaultValue: literal('CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP') },
};

module.exports = {
  async up(queryInterface) {
    await queryInterface.createTable('usage_counters', USAGE_COUNTERS);
    await queryInterface.addIndex('usage_counters', ['user_id', 'feature', 'period', 'period_start'], {
      unique: true,
      name: 'uq_usage_counter_identity',
    });
    await queryInterface.addIndex('usage_counters', ['user_id', 'feature', 'period'], {
      name: 'idx_usage_counters_lookup',
    });
  },

  async down(queryInterface) {
    await queryInterface.dropTable('usage_counters');
  },
};
