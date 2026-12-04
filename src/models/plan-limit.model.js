const { DataTypes } = require('sequelize');
const { sequelize } = require('../config/database');

/**
 * limitValue = NULL means unlimited. 0 means "none allowed" and is never
 * overloaded as unlimited. This keeps the distinction unambiguous.
 */
const PlanLimit = sequelize.define('PlanLimit', {
  id: { type: DataTypes.BIGINT.UNSIGNED, autoIncrement: true, primaryKey: true },
  planId: { type: DataTypes.BIGINT.UNSIGNED, allowNull: false },
  feature: { type: DataTypes.STRING(64), allowNull: false },
  period: { type: DataTypes.ENUM('daily', 'monthly', 'lifetime'), allowNull: false },
  limitValue: { type: DataTypes.BIGINT.UNSIGNED, allowNull: true },
}, {
  tableName: 'plan_limits',
});

const listForPlan = (planId, options = {}) =>
  PlanLimit.findAll({ where: { planId }, order: [['feature', 'ASC'], ['period', 'ASC']], ...options });

module.exports = { PlanLimit, listForPlan };
