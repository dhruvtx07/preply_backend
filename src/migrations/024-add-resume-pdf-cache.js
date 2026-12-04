'use strict';
const { DataTypes } = require('sequelize');

/** Stores the completed resume artifact so repeat downloads are instant. */
module.exports = {
  async up(queryInterface) {
    await queryInterface.addColumn('interview_reports', 'resume_pdf', {
      type: DataTypes.BLOB('medium'),
      allowNull: true,
    });
    await queryInterface.addColumn('interview_reports', 'resume_pdf_created_at', {
      type: DataTypes.DATE,
      allowNull: true,
    });
  },
  async down(queryInterface) {
    await queryInterface.removeColumn('interview_reports', 'resume_pdf_created_at');
    await queryInterface.removeColumn('interview_reports', 'resume_pdf');
  },
};
