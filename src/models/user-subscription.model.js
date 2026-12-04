const { DataTypes } = require('sequelize');
const { sequelize } = require('../config/database');

const UserSubscription = sequelize.define('UserSubscription', {
  id: { type: DataTypes.BIGINT.UNSIGNED, autoIncrement: true, primaryKey: true },
  userId: { type: DataTypes.BIGINT.UNSIGNED, allowNull: true },
  planId: { type: DataTypes.BIGINT.UNSIGNED, allowNull: false },
  // Snapshot for history even if the plan row is later renamed.
  planCode: { type: DataTypes.STRING(50), allowNull: false },
  status: { type: DataTypes.ENUM('active', 'expired', 'cancelled', 'superseded'), allowNull: false, defaultValue: 'active' },
  startsAt: { type: DataTypes.DATE, allowNull: false },
  endsAt: { type: DataTypes.DATE, allowNull: true },
  cancelAtPeriodEnd: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  // Paid plans snapshot their entitlements at activation. NULL means
  // "resolve the current plan limits" (used for the Free plan).
  entitlements: { type: DataTypes.JSON, allowNull: true },
  source: { type: DataTypes.ENUM('signup', 'payment', 'migration', 'admin'), allowNull: false, defaultValue: 'signup' },
  paymentOrderId: { type: DataTypes.BIGINT.UNSIGNED, allowNull: true },
}, {
  tableName: 'user_subscriptions',
});

module.exports = { UserSubscription };
