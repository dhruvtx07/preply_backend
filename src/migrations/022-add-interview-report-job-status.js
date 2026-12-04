/**
 * 022 — interview_reports async job tracking & unread update status.
 * Enables non-blocking background report generation (`202 Accepted`),
 * stage progress tracking, failure reporting, and "New / Ready" History badges.
 * Run: npx sequelize-cli db:migrate
 */
const { DataTypes } = require('sequelize');

module.exports = {
  async up(queryInterface) {
    await queryInterface.addColumn('interview_reports', 'status', {
      type: DataTypes.ENUM('queued', 'processing', 'ready', 'failed'),
      allowNull: false,
      defaultValue: 'ready',
    });

    await queryInterface.addColumn('interview_reports', 'stage', {
      type: DataTypes.STRING(64),
      allowNull: true,
      defaultValue: null,
    });

    await queryInterface.addColumn('interview_reports', 'error_code', {
      type: DataTypes.STRING(64),
      allowNull: true,
      defaultValue: null,
    });

    await queryInterface.addColumn('interview_reports', 'error_message', {
      type: DataTypes.STRING(500),
      allowNull: true,
      defaultValue: null,
    });

    await queryInterface.addColumn('interview_reports', 'started_at', {
      type: DataTypes.DATE,
      allowNull: true,
      defaultValue: null,
    });

    await queryInterface.addColumn('interview_reports', 'completed_at', {
      type: DataTypes.DATE,
      allowNull: true,
      defaultValue: null,
    });

    await queryInterface.addColumn('interview_reports', 'seen_at', {
      type: DataTypes.DATE,
      allowNull: true,
      defaultValue: null,
    });

    // Existing historical reports are already ready & seen so users don't get
    // flooded with "New" badges after upgrading.
    await queryInterface.sequelize.query(
      'UPDATE `interview_reports` SET `completed_at` = `created_at`, `seen_at` = `created_at` WHERE `status` = \'ready\'',
    );

    await queryInterface.addIndex('interview_reports', ['user_id', 'status'], {
      name: 'idx_interview_reports_user_status',
    });
  },

  async down(queryInterface) {
    await queryInterface.removeIndex('interview_reports', 'idx_interview_reports_user_status');
    await queryInterface.removeColumn('interview_reports', 'seen_at');
    await queryInterface.removeColumn('interview_reports', 'completed_at');
    await queryInterface.removeColumn('interview_reports', 'started_at');
    await queryInterface.removeColumn('interview_reports', 'error_message');
    await queryInterface.removeColumn('interview_reports', 'error_code');
    await queryInterface.removeColumn('interview_reports', 'stage');
    await queryInterface.removeColumn('interview_reports', 'status');
  },
};
