const { DataTypes } = require('sequelize');
const { sequelize } = require('../config/database');

/**
 * Current progressive-throttle position for one user + feature.
 * Plan rules live in plan_throttle_settings; this table stores only state.
 */
const UserThrottleState = sequelize.define('UserThrottleState', {
  id: { type: DataTypes.BIGINT.UNSIGNED, autoIncrement: true, primaryKey: true },
  userId: { type: DataTypes.BIGINT.UNSIGNED, allowNull: false },
  feature: { type: DataTypes.STRING(64), allowNull: false },
  consecutiveSuccesses: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 0 },
  lastSuccessfulRequestAt: { type: DataTypes.DATE, allowNull: true },
  nextAllowedAt: { type: DataTypes.DATE, allowNull: true },
}, {
  tableName: 'user_throttle_states',
});

module.exports = { UserThrottleState };
