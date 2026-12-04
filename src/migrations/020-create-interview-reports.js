/**
 * 020 — interview_reports (AI-generated interview preparation reports)
 * One row per generated report, owned by the requesting user. CASCADE keeps
 * personal content from outliving the account (unlike usage_logs, which is a
 * ledger and survives deletion on purpose). The AI's question/gap/plan
 * payloads are stored as JSON exactly as produced — no reshaping layer.
 * Run: npx sequelize-cli db:migrate
 */
const { DataTypes, literal } = require('sequelize');

const INTERVIEW_REPORTS = {
  id: { type: DataTypes.BIGINT.UNSIGNED, primaryKey: true, autoIncrement: true },
  user_id: {
    type: DataTypes.BIGINT.UNSIGNED,
    allowNull: false,
    references: { model: 'users', key: 'id' },
    onDelete: 'CASCADE',
  },
  title: { type: DataTypes.STRING(191), allowNull: false },
  job_description: { type: DataTypes.TEXT, allowNull: false },
  // Resumes can be long — MEDIUMTEXT (16MB) instead of TEXT (64KB).
  resume: { type: DataTypes.TEXT({ length: 'medium' }), allowNull: true },
  self_description: { type: DataTypes.TEXT, allowNull: true },
  match_score: { type: DataTypes.INTEGER.UNSIGNED, allowNull: true },
  technical_questions: { type: DataTypes.JSON, allowNull: true },
  behavioral_questions: { type: DataTypes.JSON, allowNull: true },
  skill_gaps: { type: DataTypes.JSON, allowNull: true },
  preparation_plan: { type: DataTypes.JSON, allowNull: true },
  created_at: { type: DataTypes.DATE, allowNull: false, defaultValue: literal('CURRENT_TIMESTAMP') },
  updated_at: { type: DataTypes.DATE, allowNull: false, defaultValue: literal('CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP') },
};

module.exports = {
  async up(queryInterface) {
    await queryInterface.createTable('interview_reports', INTERVIEW_REPORTS);
    // List queries are always "this user's reports, newest first".
    await queryInterface.addIndex('interview_reports', ['user_id', 'created_at'], {
      name: 'idx_interview_reports_user_created',
    });
  },

  async down(queryInterface) {
    await queryInterface.dropTable('interview_reports');
  },
};
