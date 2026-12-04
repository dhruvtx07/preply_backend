/**
 * 019 — user_throttle_states (current progressive-throttle state per user + feature)
 * Unique (user_id, feature) is the concurrency identity: state rows are created
 * with INSERT … ON DUPLICATE KEY UPDATE and then locked with SELECT … FOR UPDATE.
 * Run: npx sequelize-cli db:migrate
 */
const { DataTypes, literal } = require('sequelize');

const USER_THROTTLE_STATES = {
  id: { type: DataTypes.BIGINT.UNSIGNED, primaryKey: true, autoIncrement: true },
  user_id: {
    type: DataTypes.BIGINT.UNSIGNED,
    allowNull: false,
    references: { model: 'users', key: 'id' },
    onDelete: 'CASCADE',
  },
  feature: { type: DataTypes.STRING(64), allowNull: false },
  consecutive_successes: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 0 },
  last_successful_request_at: { type: DataTypes.DATE, allowNull: true },
  next_allowed_at: { type: DataTypes.DATE, allowNull: true },
  created_at: { type: DataTypes.DATE, allowNull: false, defaultValue: literal('CURRENT_TIMESTAMP') },
  updated_at: { type: DataTypes.DATE, allowNull: false, defaultValue: literal('CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP') },
};

module.exports = {
  async up(queryInterface) {
    await queryInterface.createTable('user_throttle_states', USER_THROTTLE_STATES);
    await queryInterface.addIndex('user_throttle_states', ['user_id', 'feature'], {
      unique: true,
      name: 'uq_user_throttle_user_feature',
    });
    await queryInterface.addIndex('user_throttle_states', ['next_allowed_at'], {
      name: 'idx_user_throttle_next_allowed',
    });
  },

  async down(queryInterface) {
    await queryInterface.dropTable('user_throttle_states');
  },
};
