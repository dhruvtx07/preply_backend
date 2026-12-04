const { DataTypes } = require('sequelize');
const { sequelize } = require('../config/database');

const PaymentOrder = sequelize.define('PaymentOrder', {
  id: { type: DataTypes.BIGINT.UNSIGNED, autoIncrement: true, primaryKey: true },
  userId: { type: DataTypes.BIGINT.UNSIGNED, allowNull: true },
  planId: { type: DataTypes.BIGINT.UNSIGNED, allowNull: false },
  planCode: { type: DataTypes.STRING(50), allowNull: false },
  // Amount is ALWAYS copied from the plan row, never from the frontend.
  amount: { type: DataTypes.DECIMAL(12, 2), allowNull: false },
  currency: { type: DataTypes.STRING(3), allowNull: false, defaultValue: 'INR' },
  status: { type: DataTypes.ENUM('pending', 'paid', 'failed', 'cancelled', 'refunded'), allowNull: false, defaultValue: 'pending' },
  provider: { type: DataTypes.STRING(50), allowNull: false, defaultValue: 'manual' },
  providerOrderId: { type: DataTypes.STRING(191), allowNull: true },
  providerPaymentId: { type: DataTypes.STRING(191), allowNull: true },
  checkoutKey: { type: DataTypes.STRING(128), allowNull: true },
  metadata: { type: DataTypes.JSON, allowNull: true },
  paidAt: { type: DataTypes.DATE, allowNull: true },
}, {
  tableName: 'payment_orders',
});

module.exports = { PaymentOrder };
