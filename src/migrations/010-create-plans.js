/**
 * 010 — plans (product tiers: FREE / PRO / PREMIUM / future configurable plans)
 * Run: npx sequelize-cli db:migrate
 */
const { DataTypes, literal } = require('sequelize');

const PLANS = {
  id: { type: DataTypes.BIGINT.UNSIGNED, primaryKey: true, autoIncrement: true },
  code: { type: DataTypes.STRING(50), allowNull: false, unique: true },
  name: { type: DataTypes.STRING(100), allowNull: false },
  description: { type: DataTypes.STRING(500), allowNull: true },
  price: { type: DataTypes.DECIMAL(12, 2), allowNull: false, defaultValue: 0 },
  currency: { type: DataTypes.STRING(3), allowNull: false, defaultValue: 'INR' },
  billing_interval: { type: DataTypes.ENUM('none', 'month', 'year', 'lifetime'), allowNull: false, defaultValue: 'none' },
  status: { type: DataTypes.ENUM('active', 'inactive'), allowNull: false, defaultValue: 'active' },
  // The default plan is resolved by this flag, never by a hardcoded plan id.
  is_default: { type: DataTypes.TINYINT(1), allowNull: false, defaultValue: 0 },
  sort_order: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
  // UTC-stamped DB defaults — see 001 — users.
  created_at: { type: DataTypes.DATE, allowNull: false, defaultValue: literal('CURRENT_TIMESTAMP') },
  updated_at: { type: DataTypes.DATE, allowNull: false, defaultValue: literal('CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP') },
};

module.exports = {
  async up(queryInterface) {
    await queryInterface.createTable('plans', PLANS);
    await queryInterface.addIndex('plans', ['status', 'sort_order'], { name: 'idx_plans_status_sort' });
  },

  async down(queryInterface) {
    await queryInterface.dropTable('plans');
  },
};
