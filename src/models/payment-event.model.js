const { DataTypes } = require('sequelize');
const { sequelize } = require('../config/database');

/** Provider event ledger — unique provider_event_id makes webhooks replay-safe. */
const PaymentEvent = sequelize.define('PaymentEvent', {
  id: { type: DataTypes.BIGINT.UNSIGNED, autoIncrement: true, primaryKey: true },
  paymentOrderId: { type: DataTypes.BIGINT.UNSIGNED, allowNull: false },
  providerEventId: { type: DataTypes.STRING(191), allowNull: false, unique: true },
  eventType: { type: DataTypes.STRING(100), allowNull: false },
  payload: { type: DataTypes.JSON, allowNull: true },
  processedAt: { type: DataTypes.DATE, allowNull: false },
}, {
  tableName: 'payment_events',
});

module.exports = { PaymentEvent };
