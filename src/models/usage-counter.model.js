const { DataTypes } = require('sequelize');
const { sequelize } = require('../config/database');

/**
 * Aggregate counter for one user + feature + period type + period start.
 * period_start is an opaque string identity:
 *   calendar mode → 'YYYY-MM-DD' (local calendar date / first of month)
 *   anchored mode → ISO timestamp of the first request that opened the window
 * Keeping both in one string column avoids timezone conversion bugs and lets
 * the mode be switched without rewriting history.
 */
const UsageCounter = sequelize.define('UsageCounter', {
  id: { type: DataTypes.BIGINT.UNSIGNED, autoIncrement: true, primaryKey: true },
  userId: { type: DataTypes.BIGINT.UNSIGNED, allowNull: false },
  feature: { type: DataTypes.STRING(64), allowNull: false },
  period: { type: DataTypes.ENUM('daily', 'monthly', 'lifetime'), allowNull: false },
  periodStart: { type: DataTypes.STRING(40), allowNull: false },
  used: { type: DataTypes.BIGINT.UNSIGNED, allowNull: false, defaultValue: 0 },
}, {
  tableName: 'usage_counters',
});

module.exports = { UsageCounter };
