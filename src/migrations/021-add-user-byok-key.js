/**
 * 021 — Add encrypted BYOK Gemini API key column (`ai_api_key_enc`) to `users`.
 */
const { DataTypes } = require('sequelize');

module.exports = {
  async up(queryInterface) {
    await queryInterface.addColumn('users', 'ai_api_key_enc', {
      type: DataTypes.TEXT,
      allowNull: true,
    });
  },

  async down(queryInterface) {
    await queryInterface.removeColumn('users', 'ai_api_key_enc');
  },
};
