/**
 * 015 — payment_orders (purchase intent; activation only after a verified event)
 * Run: npx sequelize-cli db:migrate
 */
const { DataTypes, literal } = require('sequelize');

const PAYMENT_ORDERS = {
  id: { type: DataTypes.BIGINT.UNSIGNED, primaryKey: true, autoIncrement: true },
  user_id: {
    type: DataTypes.BIGINT.UNSIGNED,
    // Preserve purchase history when an account is deleted.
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
  amount: { type: DataTypes.DECIMAL(12, 2), allowNull: false },
  currency: { type: DataTypes.STRING(3), allowNull: false, defaultValue: 'INR' },
  status: { type: DataTypes.ENUM('pending', 'paid', 'failed', 'cancelled', 'refunded'), allowNull: false, defaultValue: 'pending' },
  provider: { type: DataTypes.STRING(50), allowNull: false, defaultValue: 'manual' },
  provider_order_id: { type: DataTypes.STRING(191), allowNull: true },
  provider_payment_id: { type: DataTypes.STRING(191), allowNull: true },
  checkout_key: { type: DataTypes.STRING(128), allowNull: true },
  metadata: { type: DataTypes.JSON, allowNull: true },
  paid_at: { type: DataTypes.DATE, allowNull: true },
  created_at: { type: DataTypes.DATE, allowNull: false, defaultValue: literal('CURRENT_TIMESTAMP') },
  updated_at: { type: DataTypes.DATE, allowNull: false, defaultValue: literal('CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP') },
};

module.exports = {
  async up(queryInterface) {
    await queryInterface.createTable('payment_orders', PAYMENT_ORDERS);
    await queryInterface.addIndex('payment_orders', ['user_id', 'checkout_key'], {
      unique: true,
      name: 'uq_payment_order_checkout',
    });
    await queryInterface.addIndex('payment_orders', ['provider_order_id'], {
      unique: true,
      name: 'uq_payment_order_provider',
    });
    await queryInterface.addIndex('payment_orders', ['user_id', 'status'], { name: 'idx_payment_orders_user_status' });
  },

  async down(queryInterface) {
    await queryInterface.dropTable('payment_orders');
  },
};
