const { DataTypes } = require('sequelize');
const { sequelize } = require('../config/database');

const AiInteractionLog = sequelize.define('AiInteractionLog', {
  id: { type: DataTypes.BIGINT.UNSIGNED, autoIncrement: true, primaryKey: true },
  userId: { type: DataTypes.BIGINT.UNSIGNED, allowNull: true },
  interviewReportId: { type: DataTypes.BIGINT.UNSIGNED, allowNull: true },
  operation: { type: DataTypes.STRING(64), allowNull: false },
  phase: { type: DataTypes.STRING(64), allowNull: false },
  attempt: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
  status: { type: DataTypes.STRING(16), allowNull: false },
  durationMs: { type: DataTypes.INTEGER.UNSIGNED, allowNull: true },
  requestPayload: { type: DataTypes.JSON, allowNull: true },
  responsePayload: { type: DataTypes.JSON, allowNull: true },
  errorPayload: { type: DataTypes.JSON, allowNull: true },
}, { tableName: 'ai_interaction_logs' });

const write = async (entry) => {
  try {
    return await AiInteractionLog.create(entry);
  } catch (error) {
    // Observability must never make the user-facing AI operation fail.
    require('../utils/logger').logger.warn(`AI interaction log write failed: ${error.message}`);
    return null;
  }
};

module.exports = { AiInteractionLog, write };
