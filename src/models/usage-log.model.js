const { DataTypes } = require('sequelize');
const { sequelize } = require('../config/database');

/**
 * Append-oriented usage ledger. user_id deliberately has no FK (same pattern
 * as error_logs) so audit history survives account deletion.
 */
const UsageLog = sequelize.define('UsageLog', {
  id: { type: DataTypes.BIGINT.UNSIGNED, autoIncrement: true, primaryKey: true },
  userId: { type: DataTypes.BIGINT.UNSIGNED, allowNull: false },
  subscriptionId: { type: DataTypes.BIGINT.UNSIGNED, allowNull: true },
  feature: { type: DataTypes.STRING(64), allowNull: false },
  quantity: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false },
  requestKey: { type: DataTypes.STRING(128), allowNull: false },
  status: { type: DataTypes.ENUM('consumed', 'reversed', 'reversal', 'failed'), allowNull: false, defaultValue: 'consumed' },
  reversalOfId: { type: DataTypes.BIGINT.UNSIGNED, allowNull: true },
  // Calendar mode stores 'YYYY-MM-DD'; anchored mode stores an ISO timestamp.
  dailyPeriodStart: { type: DataTypes.STRING(40), allowNull: true },
  monthlyPeriodStart: { type: DataTypes.STRING(40), allowNull: true },
  lifetimePeriodStart: { type: DataTypes.STRING(40), allowNull: true },
  metadata: { type: DataTypes.JSON, allowNull: true },
}, {
  tableName: 'usage_logs',
});

module.exports = { UsageLog };
