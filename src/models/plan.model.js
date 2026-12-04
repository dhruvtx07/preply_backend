const { DataTypes } = require('sequelize');
const { sequelize } = require('../config/database');

const Plan = sequelize.define('Plan', {
  id: { type: DataTypes.BIGINT.UNSIGNED, autoIncrement: true, primaryKey: true },
  code: { type: DataTypes.STRING(50), allowNull: false, unique: true },
  name: { type: DataTypes.STRING(100), allowNull: false },
  description: { type: DataTypes.STRING(500), allowNull: true },
  price: { type: DataTypes.DECIMAL(12, 2), allowNull: false, defaultValue: 0 },
  currency: { type: DataTypes.STRING(3), allowNull: false, defaultValue: 'INR' },
  billingInterval: { type: DataTypes.ENUM('none', 'month', 'year', 'lifetime'), allowNull: false, defaultValue: 'none' },
  status: { type: DataTypes.ENUM('active', 'inactive'), allowNull: false, defaultValue: 'active' },
  isDefault: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  sortOrder: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
}, {
  tableName: 'plans',
});

const findActiveByCode = (code, options = {}) =>
  Plan.findOne({ where: { code, status: 'active' }, ...options });

const findById = (id, options = {}) => Plan.findByPk(id, options);

const findDefault = (options = {}) =>
  Plan.findOne({ where: { isDefault: true, status: 'active' }, ...options });

const listActive = (options = {}) =>
  Plan.findAll({
    where: { status: 'active' },
    order: [['sortOrder', 'ASC'], ['id', 'ASC']],
    ...options,
  });

module.exports = { Plan, findActiveByCode, findById, findDefault, listActive };
