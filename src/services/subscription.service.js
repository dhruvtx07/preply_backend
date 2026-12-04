const { Op } = require('sequelize');
const { sequelize } = require('../config/database');
const { UserSubscription } = require('../models');
const planService = require('./plan.service');
const { addBillingInterval } = require('../utils/period');
const { ApiError, badRequest, notFound } = require('../utils/error');

const PAID_INTERVALS = ['month', 'year', 'lifetime'];

const asPlain = (row) => (row && row.get ? row.get({ plain: true }) : row);

const lockUser = async (userId, transaction) => {
  const rows = await sequelize.query(
    'SELECT `id` FROM `users` WHERE `id` = ? FOR UPDATE',
    { replacements: [userId], transaction, type: sequelize.QueryTypes.SELECT },
  );
  if (!rows.length) throw notFound('User not found');
};

const activeWindow = (now) => ({
  status: 'active',
  startsAt: { [Op.lte]: now },
  [Op.or]: [{ endsAt: null }, { endsAt: { [Op.gt]: now } }],
});

const findActiveSubscription = async (userId, { now = new Date(), transaction, lock = false } = {}) =>
  UserSubscription.findOne({
    where: { userId, ...activeWindow(now) },
    order: [['startsAt', 'DESC'], ['id', 'DESC']],
    transaction,
    ...(lock && transaction ? { lock: transaction.LOCK.UPDATE } : {}),
  });

const parseEntitlements = (value) => {
  if (!value) return null;
  if (typeof value === 'string') {
    try {
      return JSON.parse(value);
    } catch {
      return null;
    }
  }
  return value;
};

/** Paid plans use their activation snapshot; Free resolves live plan limits. */
const resolveEntitlements = async (subscription, plan, { transaction } = {}) => {
  const snapshot = parseEntitlements(subscription.entitlements);
  if (snapshot) return snapshot;
  return planService.getEntitlements(subscription.planId || plan.id, { transaction });
};

const serializeSubscription = (subscription, plan = null) => {
  const row = asPlain(subscription);
  if (!row) return null;

  return {
    id: Number(row.id),
    planCode: row.planCode,
    planName: plan ? plan.name : undefined,
    status: row.status,
    startsAt: row.startsAt,
    endsAt: row.endsAt,
    cancelAtPeriodEnd: Boolean(row.cancelAtPeriodEnd),
    source: row.source,
    createdAt: row.createdAt,
  };
};

/**
 * Idempotently ensures the user has a currently valid subscription.
 * Expired paid subscriptions are marked expired and the default Free plan is
 * assigned. A user-row lock serialises concurrent requests (signup + API).
 */
const assignDefaultFreePlan = async (userId, {
  transaction,
  now = new Date(),
  source = 'signup',
} = {}) => {
  const run = async (t) => {
    await lockUser(userId, t);

    const existing = await findActiveSubscription(userId, { now, transaction: t, lock: true });
    if (existing) {
      const plan = await planService.getPlanById(existing.planId, { transaction: t });
      return { subscription: existing, plan, created: false };
    }

    // Anything still marked active but outside its window is stale history.
    await UserSubscription.update(
      { status: 'expired' },
      {
        where: {
          userId,
          status: 'active',
          [Op.or]: [{ endsAt: { [Op.lte]: now } }, { startsAt: { [Op.gt]: now } }],
        },
        transaction: t,
      },
    );

    const plan = await planService.getDefaultPlan({ transaction: t });
    if (!plan) {
      throw new ApiError(500, 'DEFAULT_PLAN_MISSING', 'Default plan is not configured. Run the plans seeder.');
    }

    const subscription = await UserSubscription.create({
      userId,
      planId: plan.id,
      planCode: plan.code,
      status: 'active',
      startsAt: now,
      endsAt: null,
      cancelAtPeriodEnd: false,
      // Free limits stay live so admins can tune the Free tier.
      entitlements: null,
      source,
      paymentOrderId: null,
    }, { transaction: t });

    return { subscription, plan, created: true };
  };

  if (transaction) return run(transaction);
  return sequelize.transaction(run);
};

/**
 * Public resolution used by every quota operation. The fast path is a plain
 * read; only users without a valid subscription pay for the provisioning
 * transaction and user-row lock.
 */
const ensureActiveSubscription = async (userId, { now = new Date() } = {}) => {
  const active = await findActiveSubscription(userId, { now });
  if (active) {
    const plan = await planService.getPlanById(active.planId);
    return { subscription: active, plan, created: false };
  }
  return assignDefaultFreePlan(userId, { now, source: 'migration' });
};

const getCurrentSubscription = async (userId, { now = new Date() } = {}) => {
  const { subscription, plan } = await ensureActiveSubscription(userId, { now });
  const entitlements = await resolveEntitlements(subscription, plan);
  return {
    subscription: serializeSubscription(subscription, plan),
    plan: planService.serializePlan(plan),
    entitlements,
  };
};

/**
 * Activation is a trusted-server operation. `payment.service` calls it only
 * after verifying a signed webhook. Existing active plans are superseded,
 * usage counters and logs are untouched, and paid entitlements are snapshotted.
 */
const activatePaidPlan = async ({
  userId,
  planCode,
  paymentOrderId = null,
  startsAt = new Date(),
  source = 'payment',
  transaction,
} = {}) => {
  const run = async (t) => {
    const plan = await planService.getActivePlanByCode(planCode, { transaction: t });
    if (!plan) throw notFound(`Plan "${planCode}" not found`);
    if (Number(plan.price) <= 0 || !PAID_INTERVALS.includes(plan.billingInterval)) {
      throw badRequest('This plan cannot be purchased.');
    }

    await lockUser(userId, t);
    const current = await findActiveSubscription(userId, { now: startsAt, transaction: t, lock: true });

    // Snapshot the purchased entitlements so later plan edits cannot change them.
    const entitlements = await planService.getEntitlements(plan.id, { transaction: t });
    const endsAt = plan.billingInterval === 'lifetime'
      ? null
      : addBillingInterval(startsAt, plan.billingInterval);

    if (current) {
      await current.update({
        status: 'superseded',
        endsAt: startsAt,
        cancelAtPeriodEnd: false,
      }, { transaction: t });
    }

    const subscription = await UserSubscription.create({
      userId,
      planId: plan.id,
      planCode: plan.code,
      status: 'active',
      startsAt,
      endsAt,
      cancelAtPeriodEnd: false,
      entitlements,
      source,
      paymentOrderId,
    }, { transaction: t });

    return { subscription, plan, supersededId: current ? current.id : null };
  };

  if (transaction) return run(transaction);
  return sequelize.transaction(run);
};

/** Cancellation takes effect at the end of the paid term. */
const cancelSubscription = async (userId, { now = new Date() } = {}) => {
  return sequelize.transaction(async (t) => {
    await lockUser(userId, t);
    const subscription = await findActiveSubscription(userId, { now, transaction: t, lock: true });
    if (!subscription) throw notFound('No active subscription found');

    const plan = await planService.getPlanById(subscription.planId, { transaction: t });
    if (!plan || Number(plan.price) <= 0) throw badRequest('The Free plan cannot be cancelled.');

    if (!subscription.cancelAtPeriodEnd) {
      await subscription.update({ cancelAtPeriodEnd: true }, { transaction: t });
    }

    return serializeSubscription(subscription, plan);
  });
};

/**
 * Safe lifecycle helper for an ops task. Quota resets never need a cron; this
 * only moves subscriptions past their end date to the Free fallback.
 */
const expireDueSubscriptions = async ({ now = new Date(), limit = 500 } = {}) => {
  const due = await UserSubscription.findAll({
    where: { status: 'active', endsAt: { [Op.lte]: now } },
    order: [['endsAt', 'ASC']],
    limit,
  });

  let expired = 0;
  for (const subscription of due) {
    await sequelize.transaction(async (t) => {
      await lockUser(subscription.userId, t);
      const fresh = await UserSubscription.findByPk(subscription.id, { transaction: t, lock: t.LOCK.UPDATE });
      if (fresh && fresh.status === 'active' && fresh.endsAt && fresh.endsAt <= now) {
        await fresh.update({ status: 'expired', cancelAtPeriodEnd: false }, { transaction: t });
        expired += 1;
      }
      await assignDefaultFreePlan(subscription.userId, { transaction: t, now, source: 'migration' });
    });
  }

  return { expired };
};

/** One-off backfill for users that predate the subscription system. */
const backfillSubscriptions = async ({ batchSize = 100, now = new Date() } = {}) => {
  let provisioned = 0;

  // eslint-disable-next-line no-constant-condition
  while (true) {
    const rows = await sequelize.query(
      `SELECT u.\`id\`
         FROM \`users\` u
         LEFT JOIN \`user_subscriptions\` s
           ON s.\`user_id\` = u.\`id\`
          AND s.\`status\` = 'active'
          AND s.\`starts_at\` <= ?
          AND (s.\`ends_at\` IS NULL OR s.\`ends_at\` > ?)
        WHERE s.\`id\` IS NULL
        ORDER BY u.\`id\` ASC
        LIMIT ?`,
      { replacements: [now, now, batchSize], type: sequelize.QueryTypes.SELECT },
    );

    if (!rows.length) break;

    for (const row of rows) {
      const result = await assignDefaultFreePlan(row.id, { now, source: 'migration' });
      if (result.created) provisioned += 1;
    }

    if (rows.length < batchSize) break;
  }

  return { provisioned };
};

module.exports = {
  assignDefaultFreePlan,
  ensureActiveSubscription,
  getCurrentSubscription,
  findActiveSubscription,
  resolveEntitlements,
  activatePaidPlan,
  cancelSubscription,
  expireDueSubscriptions,
  backfillSubscriptions,
  serializeSubscription,
  asPlain,
  PAID_INTERVALS,
};
