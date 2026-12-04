/**
 * 012 — user_subscriptions (current + full plan history)
 * Only one active subscription per user is enforced in the service layer
 * inside a transaction with a user-row lock (MariaDB has no partial index).
 * Run: npx sequelize-cli db:migrate
 */
const { DataTypes, literal } = require('sequelize');

const USER_SUBSCRIPTIONS = {
  id: { type: DataTypes.BIGINT.UNSIGNED, primaryKey: true, autoIncrement: true },
  user_id: {
    type: DataTypes.BIGINT.UNSIGNED,
    // SET NULL keeps billing history after an account deletion without
    // blocking the existing user-deletion flow.
    allowNull: true,
    references: { model: 'users', key: 'id' },
    onDelete: 'SET NULL',
  },
  plan_id: {
    type: DataTypes.BIGINT.UNSIGNED,
    allowNull: false,
    references: { model: 'plans', key: 'id' },
    onDelete: 'RESTRICT',
  },
  plan_code: { type: DataTypes.STRING(50), allowNull: false },
  status: { type: DataTypes.ENUM('active', 'expired', 'cancelled', 'superseded'), allowNull: false, defaultValue: 'active' },
  starts_at: { type: DataTypes.DATE, allowNull: false },
  ends_at: { type: DataTypes.DATE, allowNull: true },
  cancel_at_period_end: { type: DataTypes.TINYINT(1), allowNull: false, defaultValue: 0 },
  // Paid-plan entitlement snapshot (NULL for Free → current plan limits).
  entitlements: { type: DataTypes.JSON, allowNull: true },
  source: { type: DataTypes.ENUM('signup', 'payment', 'migration', 'admin'), allowNull: false, defaultValue: 'signup' },
  // Plain reference (payment_orders is created after this table).
  payment_order_id: { type: DataTypes.BIGINT.UNSIGNED, allowNull: true },
  created_at: { type: DataTypes.DATE, allowNull: false, defaultValue: literal('CURRENT_TIMESTAMP') },
  updated_at: { type: DataTypes.DATE, allowNull: false, defaultValue: literal('CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP') },
};

module.exports = {
  async up(queryInterface) {
    await queryInterface.createTable('user_subscriptions', USER_SUBSCRIPTIONS);
    await queryInterface.addIndex('user_subscriptions', ['user_id', 'status', 'starts_at', 'ends_at'], {
      name: 'idx_subscriptions_user_status_window',
    });
    await queryInterface.addIndex('user_subscriptions', ['plan_id'], { name: 'idx_subscriptions_plan' });
    await queryInterface.addIndex('user_subscriptions', ['payment_order_id'], { name: 'idx_subscriptions_order' });
  },

  async down(queryInterface) {
    await queryInterface.dropTable('user_subscriptions');
  },
};
