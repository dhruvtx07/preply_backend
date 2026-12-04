/**
 * 016 — payment_events (provider webhook ledger, replay-safe)
 * Run: npx sequelize-cli db:migrate
 */
const { DataTypes, literal } = require('sequelize');

const PAYMENT_EVENTS = {
  id: { type: DataTypes.BIGINT.UNSIGNED, primaryKey: true, autoIncrement: true },
  payment_order_id: {
    type: DataTypes.BIGINT.UNSIGNED,
    allowNull: false,
    references: { model: 'payment_orders', key: 'id' },
    onDelete: 'RESTRICT',
  },
  provider_event_id: { type: DataTypes.STRING(191), allowNull: false, unique: true },
  event_type: { type: DataTypes.STRING(100), allowNull: false },
  payload: { type: DataTypes.JSON, allowNull: true },
  processed_at: { type: DataTypes.DATE, allowNull: false },
  created_at: { type: DataTypes.DATE, allowNull: false, defaultValue: literal('CURRENT_TIMESTAMP') },
  updated_at: { type: DataTypes.DATE, allowNull: false, defaultValue: literal('CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP') },
};

module.exports = {
  async up(queryInterface) {
    await queryInterface.createTable('payment_events', PAYMENT_EVENTS);
    await queryInterface.addIndex('payment_events', ['payment_order_id'], { name: 'idx_payment_events_order' });
  },

  async down(queryInterface) {
    await queryInterface.dropTable('payment_events');
  },
};
