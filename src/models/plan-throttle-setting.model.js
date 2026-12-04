const { DataTypes } = require('sequelize');
const { sequelize } = require('../config/database');

/**
 * Progressive throttling rules for one plan + feature.
 * All durations are seconds. The service layer validates these values before
 * using them, so a bad admin edit can never silently produce a zero cooldown.
 */
const PlanThrottleSetting = sequelize.define('PlanThrottleSetting', {
  id: { type: DataTypes.BIGINT.UNSIGNED, autoIncrement: true, primaryKey: true },
  planId: { type: DataTypes.BIGINT.UNSIGNED, allowNull: false },
  feature: { type: DataTypes.STRING(64), allowNull: false },
  enabled: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
  strategy: { type: DataTypes.STRING(32), allowNull: false, defaultValue: 'progressive' },
  resetPolicy: { type: DataTypes.STRING(32), allowNull: false, defaultValue: 'idle' },
  baseDelaySeconds: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false },
  // DECIMAL keeps fractional multipliers (e.g. 1.5) exact enough for cooldowns.
  multiplier: { type: DataTypes.DECIMAL(10, 4), allowNull: false, defaultValue: 1 },
  maxDelaySeconds: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false },
  resetAfterSeconds: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 0 },
}, {
  tableName: 'plan_throttle_settings',
});

const findForPlanFeature = (planId, feature, options = {}) =>
  PlanThrottleSetting.findOne({ where: { planId, feature }, ...options });

module.exports = { PlanThrottleSetting, findForPlanFeature };
