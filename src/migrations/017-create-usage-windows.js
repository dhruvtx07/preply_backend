/**
 * 017 — anchored usage windows (per-user first-request reset cadence)
 *
 * `usage_windows` stores one anchor per user + feature + period. The anchor is
 * created on first use and locked while the window rolls, so concurrent
 * requests cannot open two windows at once.
 *
 * `period_start` must keep sub-day precision in anchored mode (e.g.
 * 2026-11-19T14:07:00.000Z), so the counter/ledger columns become strings.
 * Existing calendar rows ('2026-11-19') remain valid and readable.
 *
 * Run: npx sequelize-cli db:migrate
 */
const { DataTypes, literal } = require('sequelize');

const PERIOD_START_COLUMNS = ['daily_period_start', 'monthly_period_start', 'lifetime_period_start'];

module.exports = {
  async up(queryInterface) {
    await queryInterface.createTable('usage_windows', {
      id: { type: DataTypes.BIGINT.UNSIGNED, primaryKey: true, autoIncrement: true },
      user_id: {
        type: DataTypes.BIGINT.UNSIGNED,
        allowNull: false,
        references: { model: 'users', key: 'id' },
        onDelete: 'CASCADE',
      },
      feature: { type: DataTypes.STRING(64), allowNull: false },
      period: { type: DataTypes.ENUM('daily', 'monthly', 'lifetime'), allowNull: false },
      period_start: { type: DataTypes.STRING(40), allowNull: false },
      created_at: { type: DataTypes.DATE, allowNull: false, defaultValue: literal('CURRENT_TIMESTAMP') },
      updated_at: { type: DataTypes.DATE, allowNull: false, defaultValue: literal('CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP') },
    });

    await queryInterface.addIndex('usage_windows', ['user_id', 'feature', 'period'], {
      unique: true,
      name: 'uq_usage_window_identity',
    });
    await queryInterface.addIndex('usage_windows', ['user_id', 'feature'], {
      name: 'idx_usage_windows_user_feature',
    });

    await queryInterface.changeColumn('usage_counters', 'period_start', {
      type: DataTypes.STRING(40),
      allowNull: false,
    });

    for (const column of PERIOD_START_COLUMNS) {
      await queryInterface.changeColumn('usage_logs', column, {
        type: DataTypes.STRING(40),
        allowNull: true,
      });
    }
  },

  async down(queryInterface) {
    // Downgrading truncates anchored timestamps to their date part. Only the
    // calendar identity survives; switch USAGE_PERIOD_MODE=calendar first.
    for (const column of PERIOD_START_COLUMNS) {
      await queryInterface.changeColumn('usage_logs', column, {
        type: DataTypes.DATEONLY,
        allowNull: true,
      });
    }

    await queryInterface.changeColumn('usage_counters', 'period_start', {
      type: DataTypes.DATEONLY,
      allowNull: false,
    });

    await queryInterface.dropTable('usage_windows');
  },
};
