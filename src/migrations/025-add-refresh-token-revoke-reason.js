const { DataTypes } = require('sequelize');

/**
 * Records why a refresh token was revoked. This lets a same-browser,
 * near-simultaneous refresh rotation be handled as a recoverable race without
 * weakening explicit logout or replay-theft handling.
 */
module.exports = {
  async up(queryInterface) {
    await queryInterface.addColumn('refresh_tokens', 'revoke_reason', {
      type: DataTypes.STRING(32),
      allowNull: true,
      after: 'revoked_at',
    });
  },

  async down(queryInterface) {
    await queryInterface.removeColumn('refresh_tokens', 'revoke_reason');
  },
};
