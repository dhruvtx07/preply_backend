/**
 * 011 — plan_limits (feature-specific daily / monthly / lifetime quotas)
 * limit_value NULL = unlimited; 0 = no usage allowed.
 * Run: npx sequelize-cli db:migrate
 */
const { DataTypes, literal } = require('sequelize');

const PLAN_LIMITS = {
  id: { type: DataTypes.BIGINT.UNSIGNED, primaryKey: true, autoIncrement: true },
  plan_id: {
    type: DataTypes.BIGINT.UNSIGNED,
    allowNull: false,
    references: { model: 'plans', key: 'id' },
    onDelete: 'CASCADE',
  },
  feature: { type: DataTypes.STRING(64), allowNull: false },
  period: { type: DataTypes.ENUM('daily', 'monthly', 'lifetime'), allowNull: false },
  limit_value: { type: DataTypes.BIGINT.UNSIGNED, allowNull: true },
  created_at: { type: DataTypes.DATE, allowNull: false, defaultValue: literal('CURRENT_TIMESTAMP') },
  updated_at: { type: DataTypes.DATE, allowNull: false, defaultValue: literal('CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP') },
};

module.exports = {
  async up(queryInterface) {
    await queryInterface.createTable('plan_limits', PLAN_LIMITS);
    await queryInterface.addIndex('plan_limits', ['plan_id', 'feature', 'period'], {
      unique: true,
      name: 'uq_plan_feature_period',
    });
    await queryInterface.addIndex('plan_limits', ['feature', 'period'], { name: 'idx_plan_limits_feature_period' });
  },

  async down(queryInterface) {
    await queryInterface.dropTable('plan_limits');
  },
};
