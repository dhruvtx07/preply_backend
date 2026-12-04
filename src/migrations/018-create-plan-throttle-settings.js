/**
 * 018 — plan_throttle_settings (progressive cooldown rules per plan + feature)
 * One row per plan/feature. A missing row means throttling is not configured
 * for that feature, which is treated as disabled (quotas still apply).
 * Run: npx sequelize-cli db:migrate
 */
const { DataTypes, literal } = require('sequelize');

const PLAN_THROTTLE_SETTINGS = {
  id: { type: DataTypes.BIGINT.UNSIGNED, primaryKey: true, autoIncrement: true },
  plan_id: {
    type: DataTypes.BIGINT.UNSIGNED,
    allowNull: false,
    references: { model: 'plans', key: 'id' },
    onDelete: 'CASCADE',
  },
  feature: { type: DataTypes.STRING(64), allowNull: false },
  enabled: { type: DataTypes.TINYINT(1), allowNull: false, defaultValue: 1 },
  strategy: { type: DataTypes.STRING(32), allowNull: false, defaultValue: 'progressive' },
  reset_policy: { type: DataTypes.STRING(32), allowNull: false, defaultValue: 'idle' },
  base_delay_seconds: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false },
  multiplier: { type: DataTypes.DECIMAL(10, 4), allowNull: false, defaultValue: 1 },
  max_delay_seconds: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false },
  reset_after_seconds: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 0 },
  created_at: { type: DataTypes.DATE, allowNull: false, defaultValue: literal('CURRENT_TIMESTAMP') },
  updated_at: { type: DataTypes.DATE, allowNull: false, defaultValue: literal('CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP') },
};

module.exports = {
  async up(queryInterface) {
    await queryInterface.createTable('plan_throttle_settings', PLAN_THROTTLE_SETTINGS);
    await queryInterface.addIndex('plan_throttle_settings', ['plan_id', 'feature'], {
      unique: true,
      name: 'uq_plan_throttle_plan_feature',
    });
    await queryInterface.addIndex('plan_throttle_settings', ['feature'], {
      name: 'idx_plan_throttle_feature',
    });
  },

  async down(queryInterface) {
    await queryInterface.dropTable('plan_throttle_settings');
  },
};
