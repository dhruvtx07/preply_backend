/**
 * Model registry — import all models + associations from here in future projects.
 * Usage: const { sequelize, User, OAuthAccount } = require('./models');
 */
const user = require('./user.model');
const refreshToken = require('./refresh-token.model');
const emailToken = require('./email-token.model');
const oauthAccount = require('./oauth-account.model');
const errorLog = require('./error-log.model');
const plan = require('./plan.model');
const planLimit = require('./plan-limit.model');
const userSubscription = require('./user-subscription.model');
const usageCounter = require('./usage-counter.model');
const usageWindow = require('./usage-window.model');
const usageLog = require('./usage-log.model');
const planThrottleSetting = require('./plan-throttle-setting.model');
const userThrottleState = require('./user-throttle-state.model');
const paymentOrder = require('./payment-order.model');
const paymentEvent = require('./payment-event.model');
const interviewReport = require('./interview-report.model');
const { sequelize } = require('../config/database');

// Associations (ready for future models & eager loading)
user.User.hasMany(refreshToken.RefreshToken, { as: 'refreshTokens', foreignKey: 'user_id' });
user.User.hasMany(emailToken.EmailToken, { as: 'emailTokens', foreignKey: 'user_id' });
user.User.hasMany(oauthAccount.OAuthAccount, { as: 'oauthAccounts', foreignKey: 'user_id' });
refreshToken.RefreshToken.belongsTo(user.User, { as: 'user', foreignKey: 'user_id' });
emailToken.EmailToken.belongsTo(user.User, { as: 'user', foreignKey: 'user_id' });
oauthAccount.OAuthAccount.belongsTo(user.User, { as: 'user', foreignKey: 'user_id' });

// ── Plans, subscriptions, usage, payments ───────────────────
plan.Plan.hasMany(planLimit.PlanLimit, { as: 'limits', foreignKey: 'plan_id' });
planLimit.PlanLimit.belongsTo(plan.Plan, { as: 'plan', foreignKey: 'plan_id' });

plan.Plan.hasMany(planThrottleSetting.PlanThrottleSetting, { as: 'throttleSettings', foreignKey: 'plan_id' });
planThrottleSetting.PlanThrottleSetting.belongsTo(plan.Plan, { as: 'plan', foreignKey: 'plan_id' });

user.User.hasMany(userThrottleState.UserThrottleState, { as: 'throttleStates', foreignKey: 'user_id' });
userThrottleState.UserThrottleState.belongsTo(user.User, { as: 'user', foreignKey: 'user_id' });

user.User.hasMany(userSubscription.UserSubscription, { as: 'subscriptions', foreignKey: 'user_id' });
userSubscription.UserSubscription.belongsTo(user.User, { as: 'user', foreignKey: 'user_id' });
plan.Plan.hasMany(userSubscription.UserSubscription, { as: 'subscriptions', foreignKey: 'plan_id' });
userSubscription.UserSubscription.belongsTo(plan.Plan, { as: 'plan', foreignKey: 'plan_id' });

user.User.hasMany(usageCounter.UsageCounter, { as: 'usageCounters', foreignKey: 'user_id' });
usageCounter.UsageCounter.belongsTo(user.User, { as: 'user', foreignKey: 'user_id' });

user.User.hasMany(usageWindow.UsageWindow, { as: 'usageWindows', foreignKey: 'user_id' });
usageWindow.UsageWindow.belongsTo(user.User, { as: 'user', foreignKey: 'user_id' });

// usage_logs / error_logs keep plain user_id references (no FK) on purpose:
// the ledger survives account deletion.

user.User.hasMany(paymentOrder.PaymentOrder, { as: 'paymentOrders', foreignKey: 'user_id' });
paymentOrder.PaymentOrder.belongsTo(user.User, { as: 'user', foreignKey: 'user_id' });
plan.Plan.hasMany(paymentOrder.PaymentOrder, { as: 'paymentOrders', foreignKey: 'plan_id' });
paymentOrder.PaymentOrder.belongsTo(plan.Plan, { as: 'plan', foreignKey: 'plan_id' });

paymentOrder.PaymentOrder.hasMany(paymentEvent.PaymentEvent, { as: 'events', foreignKey: 'payment_order_id' });
paymentEvent.PaymentEvent.belongsTo(paymentOrder.PaymentOrder, { as: 'order', foreignKey: 'payment_order_id' });

// ── Interview reports ────────────────────────────────────────
// CASCADE: personal content is deleted with the account (unlike the
// usage_logs ledger, which survives deletion on purpose).
user.User.hasMany(interviewReport.InterviewReport, { as: 'interviewReports', foreignKey: 'user_id' });
interviewReport.InterviewReport.belongsTo(user.User, { as: 'user', foreignKey: 'user_id' });

// NOTE: auditing is handled by DATABASE triggers (src/migrations/005-008) — no app hooks.

module.exports = {
  sequelize,
  User: user.User,
  ...user,
  ...refreshToken,
  ...emailToken,
  ...oauthAccount,
  ...errorLog,
  ...plan,
  ...planLimit,
  ...userSubscription,
  ...usageCounter,
  ...usageWindow,
  ...usageLog,
  ...planThrottleSetting,
  ...userThrottleState,
  ...paymentOrder,
  ...paymentEvent,
  ...interviewReport,
};
