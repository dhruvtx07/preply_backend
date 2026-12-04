'use strict';
const { DataTypes } = require('sequelize');

/** Durable observability for AI requests, retries, and PDF generation. */
module.exports = {
  async up(queryInterface) {
    await queryInterface.createTable('ai_interaction_logs', {
      id: { type: DataTypes.BIGINT.UNSIGNED, autoIncrement: true, primaryKey: true },
      user_id: { type: DataTypes.BIGINT.UNSIGNED, allowNull: true },
      interview_report_id: { type: DataTypes.BIGINT.UNSIGNED, allowNull: true },
      operation: { type: DataTypes.STRING(64), allowNull: false },
      phase: { type: DataTypes.STRING(64), allowNull: false },
      attempt: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
      status: { type: DataTypes.STRING(16), allowNull: false },
      duration_ms: { type: DataTypes.INTEGER.UNSIGNED, allowNull: true },
      request_payload: { type: DataTypes.JSON, allowNull: true },
      response_payload: { type: DataTypes.JSON, allowNull: true },
      error_payload: { type: DataTypes.JSON, allowNull: true },
      created_at: { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },
      updated_at: { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },
    });
    await queryInterface.addIndex('ai_interaction_logs', ['user_id', 'created_at'], { name: 'idx_ai_logs_user_created' });
    await queryInterface.addIndex('ai_interaction_logs', ['interview_report_id', 'created_at'], { name: 'idx_ai_logs_report_created' });
    await queryInterface.addIndex('ai_interaction_logs', ['operation', 'status', 'created_at'], { name: 'idx_ai_logs_operation_status' });
  },
  async down(queryInterface) {
    await queryInterface.dropTable('ai_interaction_logs');
  },
};
