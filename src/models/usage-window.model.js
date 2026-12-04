const { DataTypes } = require('sequelize');
const { sequelize } = require('../config/database');

/**
 * One row per user + feature + period: the anchor of the current usage window.
 *
 * Anchored mode uses this as the concurrency gate — the row is created on the
 * user's first request and locked with SELECT … FOR UPDATE while the window is
 * rolled. Calendar mode does not need it, so it stays empty.
 */
const UsageWindow = sequelize.define('UsageWindow', {
  id: { type: DataTypes.BIGINT.UNSIGNED, autoIncrement: true, primaryKey: true },
  userId: { type: DataTypes.BIGINT.UNSIGNED, allowNull: false },
  feature: { type: DataTypes.STRING(64), allowNull: false },
  period: { type: DataTypes.ENUM('daily', 'monthly', 'lifetime'), allowNull: false },
  // ISO timestamp of the first request that opened the window (lifetime: epoch).
  periodStart: { type: DataTypes.STRING(40), allowNull: false },
}, {
  tableName: 'usage_windows',
});

module.exports = { UsageWindow };
