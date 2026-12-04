const crypto = require('crypto');
const { Op } = require('sequelize');
const { sequelize } = require('../config/database');
const { UsageCounter, UsageLog } = require('../models');
const { config } = require('../config/env');
const subscriptionService = require('./subscription.service');
const throttleService = require('./throttle.service');
const { normalizeFeature } = require('../utils/feature');
const {
  PERIODS,
  PERIOD_ORDER,
  PERIOD_MODES,
  getPeriodMeta,
  getPeriodMetas,
  advancePeriodStart,
  periodEndFor,
} = require('../utils/period');
const {
  badRequest,
  conflict,
  notFound,
  featureNotAvailable,
  usageLimitExceeded,
} = require('../utils/error');

const REQUEST_KEY_PATTERN = /^[A-Za-z0-9:_-]{8,128}$/;

const asPlain = (row) => (row && row.get ? row.get({ plain: true }) : row);

const dbErrorCode = (error) => error?.original?.code || error?.parent?.code || error?.code;
const isDuplicate = (error) => error?.name === 'SequelizeUniqueConstraintError' || dbErrorCode(error) === 'ER_DUP_ENTRY';
const isTransient = (error) => ['ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT', 'ER_TABLE_NOT_LOCKED'].includes(dbErrorCode(error));

const normalizeQuantity = (quantity) => {
  const value = Number(quantity ?? 1);
  if (!Number.isInteger(value) || value < 1 || value > config.usage.maxQuantity) {
    throw badRequest(`Quantity must be an integer between 1 and ${config.usage.maxQuantity}.`, { field: 'quantity' });
  }
  return value;
};

/** A client key is optional; when absent, a random key keeps the ledger unique. */
const normalizeRequestKey = (requestKey) => {
  if (requestKey === undefined || requestKey === null || requestKey === '') {
    return crypto.randomUUID();
  }

  const key = String(requestKey).trim();
  if (!REQUEST_KEY_PATTERN.test(key)) {
    throw badRequest('A valid idempotency key is required.', { field: 'Idempotency-Key' });
  }
  return key;
};

const resolveSubscriptionContext = async (userId, { now = new Date() } = {}) => {
  const { subscription, plan } = await subscriptionService.ensureActiveSubscription(userId, { now });
  const entitlements = await subscriptionService.resolveEntitlements(subscription, plan);
  return { subscription, plan, entitlements };
};

const resolveFeatureContext = async (userId, feature, { now = new Date() } = {}) => {
  const context = await resolveSubscriptionContext(userId, { now });
  const limits = context.entitlements?.[feature];

  if (!limits || !Object.keys(limits).length) throw featureNotAvailable(feature);

  const periods = Object.keys(limits).filter((period) => PERIOD_ORDER.includes(period));
  if (!periods.length) throw featureNotAvailable(feature);

  return { ...context, feature, limits, periods };
};

const counterWhere = (userId, feature, metas) => ({
  userId,
  feature,
  [Op.or]: metas.map((meta) => ({ period: meta.period, periodStart: meta.periodStart })),
});

const countersToMap = (rows) => rows.reduce((out, row) => {
  const plain = asPlain(row);
  out[plain.period] = plain;
  return out;
}, {});

const anchoredMode = () => config.usage.periodMode === PERIOD_MODES.ANCHORED;

const sortMetas = (metas) => metas
  .slice()
  .sort((a, b) => PERIOD_ORDER.indexOf(a.period) - PERIOD_ORDER.indexOf(b.period));

/**
 * Stored anchors for one user (optionally one feature), keyed by
 * `feature|period`. Reads never create or roll windows — that only happens
 * inside the consumption transaction.
 */
const readWindowAnchors = async (userId, feature = null) => {
  const params = [userId];
  let sql = 'SELECT `feature`, `period`, `period_start` FROM `usage_windows` WHERE `user_id` = ?';
  if (feature) {
    sql += ' AND `feature` = ?';
    params.push(feature);
  }

  const rows = await sequelize.query(sql, {
    replacements: params,
    type: sequelize.QueryTypes.SELECT,
  });

  return rows.reduce((out, row) => {
    out[`${row.feature}|${row.period}`] = row.period_start;
    return out;
  }, {});
};

/**
 * Anchored metas for reads. A missing anchor means the feature was never used:
 * the reported window starts now and no counter exists yet.
 */
const anchoredMetas = (feature, periods, anchorMap, now) => sortMetas(
  periods
    .filter((period) => PERIOD_ORDER.includes(period))
    .map((period) => {
      if (period === PERIODS.LIFETIME) return getPeriodMeta(period, now);
      const anchorValue = anchorMap[`${feature}|${period}`];
      const anchor = anchorValue ? new Date(anchorValue) : now;
      const start = advancePeriodStart(period, anchor, now);
      return { period, periodStart: start.toISOString(), resetsAt: periodEndFor(period, start) };
    }),
);

const buildPeriodState = (limits, metas, counterMap) => metas.map((meta) => {
  const limit = limits[meta.period];
  const counter = counterMap[meta.period];
  const used = counter ? Number(counter.used) : 0;
  const unlimited = limit === null;
  const remaining = unlimited ? null : Math.max(Number(limit) - used, 0);

  return {
    period: meta.period,
    periodStart: meta.periodStart,
    limit: unlimited ? null : Number(limit),
    used,
    remaining,
    unlimited,
    resetsAt: meta.resetsAt ? meta.resetsAt.toISOString() : null,
  };
});

const periodsToObject = (periods) => periods.reduce((out, entry) => {
  out[entry.period] = {
    limit: entry.limit,
    used: entry.used,
    remaining: entry.remaining,
    unlimited: entry.unlimited,
    periodStart: entry.periodStart,
    resetsAt: entry.resetsAt,
  };
  return out;
}, {});

const serializeLog = (row) => {
  const plain = asPlain(row);
  return {
    id: Number(plain.id),
    feature: plain.feature,
    quantity: Number(plain.quantity),
    status: plain.status,
    requestKey: plain.requestKey,
    subscriptionId: plain.subscriptionId ? Number(plain.subscriptionId) : null,
    reversalOfId: plain.reversalOfId ? Number(plain.reversalOfId) : null,
    metadata: plain.metadata || null,
    createdAt: plain.createdAt,
  };
};

const buildFeatureResponse = (context, metas, counterMap) => {
  const periods = buildPeriodState(context.limits, metas, counterMap);
  return {
    plan: { code: context.plan.code, name: context.plan.name },
    subscription: subscriptionService.serializeSubscription(context.subscription, context.plan),
    feature: context.feature,
    mode: config.usage.periodMode,
    timezone: config.usage.timezone,
    periods: periodsToObject(periods),
  };
};

/** Advisory read — no locks, never used as the authoritative check. */
const getFeatureUsage = async (userId, feature, { now = new Date() } = {}) => {
  const normalizedFeature = normalizeFeature(feature);
  const context = await resolveFeatureContext(userId, normalizedFeature, { now });
  const metas = anchoredMode()
    ? anchoredMetas(normalizedFeature, context.periods, await readWindowAnchors(userId, normalizedFeature), now)
    : getPeriodMetas(context.periods, now);
  const counters = await UsageCounter.findAll({ where: counterWhere(userId, normalizedFeature, metas) });

  return buildFeatureResponse(context, metas, countersToMap(counters));
};

const getCurrentUsage = (userId, feature, options = {}) => getFeatureUsage(userId, feature, options);

const getUsageSummary = async (userId, { now = new Date() } = {}) => {
  const context = await resolveSubscriptionContext(userId, { now });
  const features = Object.keys(context.entitlements || {}).sort();

  const anchorMap = anchoredMode() ? await readWindowAnchors(userId) : {};
  const metasByFeature = features.reduce((out, feature) => {
    const limits = context.entitlements[feature] || {};
    const periods = Object.keys(limits).filter((period) => PERIOD_ORDER.includes(period));
    out[feature] = {
      limits,
      metas: periods.length
        ? (anchoredMode() ? anchoredMetas(feature, periods, anchorMap, now) : getPeriodMetas(periods, now))
        : [],
    };
    return out;
  }, {});

  const allMetas = Object.values(metasByFeature).flatMap((entry) => entry.metas);
  let counters = [];
  if (allMetas.length) {
    counters = await UsageCounter.findAll({
      where: {
        userId,
        [Op.or]: allMetas.map((meta) => ({ period: meta.period, periodStart: meta.periodStart })),
      },
    });
  }

  const counterMap = counters.reduce((out, row) => {
    const plain = asPlain(row);
    out[`${plain.feature}|${plain.period}`] = plain;
    return out;
  }, {});

  const featurePayload = {};
  for (const feature of features) {
    const entry = metasByFeature[feature];
    const scoped = entry.metas.reduce((out, meta) => {
      const row = counterMap[`${feature}|${meta.period}`];
      if (row) out[meta.period] = row;
      return out;
    }, {});
    featurePayload[feature] = periodsToObject(buildPeriodState(entry.limits, entry.metas, scoped));
  }

  return {
    plan: { code: context.plan.code, name: context.plan.name },
    subscription: subscriptionService.serializeSubscription(context.subscription, context.plan),
    mode: config.usage.periodMode,
    timezone: config.usage.timezone,
    features: featurePayload,
  };
};

/**
 * Advisory availability check for UI decisions. Consumption still re-checks
 * everything atomically; this must never be the sole gate.
 */
const checkAvailability = async (userId, feature, quantity = 1, { now = new Date() } = {}) => {
  const normalizedFeature = normalizeFeature(feature);
  const normalizedQuantity = normalizeQuantity(quantity);
  const context = await resolveFeatureContext(userId, normalizedFeature, { now });
  const metas = anchoredMode()
    ? anchoredMetas(normalizedFeature, context.periods, await readWindowAnchors(userId, normalizedFeature), now)
    : getPeriodMetas(context.periods, now);
  const counters = await UsageCounter.findAll({
    where: counterWhere(userId, normalizedFeature, metas),
  });
  const periods = buildPeriodState(context.limits, metas, countersToMap(counters));
  const exhausted = periods.filter((entry) => !entry.unlimited && entry.used + normalizedQuantity > entry.limit);

  return {
    available: exhausted.length === 0,
    feature: normalizedFeature,
    quantity: normalizedQuantity,
    plan: { code: context.plan.code, name: context.plan.name },
    periods: periodsToObject(periods),
    exhausted: exhausted.map((entry) => entry.period),
  };
};

const upsertCounter = async ({ userId, feature, period, periodStart, transaction }) => {
  await sequelize.query(
    `INSERT INTO \`usage_counters\`
       (\`user_id\`, \`feature\`, \`period\`, \`period_start\`, \`used\`, \`created_at\`, \`updated_at\`)
     VALUES (?, ?, ?, ?, 0, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
     ON DUPLICATE KEY UPDATE \`id\` = \`id\``,
    { replacements: [userId, feature, period, periodStart], transaction },
  );
};

const lockCounter = async ({ userId, feature, period, periodStart, transaction }) => {
  const rows = await sequelize.query(
    `SELECT \`id\`, \`used\`
       FROM \`usage_counters\`
      WHERE \`user_id\` = ? AND \`feature\` = ? AND \`period\` = ? AND \`period_start\` = ?
      FOR UPDATE`,
    {
      replacements: [userId, feature, period, periodStart],
      transaction,
      type: sequelize.QueryTypes.SELECT,
    },
  );
  return rows[0] || null;
};

const incrementCounter = async ({ id, quantity, transaction }) => {
  await sequelize.query(
    'UPDATE `usage_counters` SET `used` = `used` + ?, `updated_at` = CURRENT_TIMESTAMP WHERE `id` = ?',
    { replacements: [quantity, id], transaction },
  );
};

const quarantineFirst = (metas) => [...metas].sort(
  (a, b) => PERIOD_ORDER.indexOf(a.period) - PERIOD_ORDER.indexOf(b.period),
);

/**
 * Creates-or-locks the anchor row and returns the start of the window that
 * contains `now`. The UPDATE only happens when the cadence crossed a boundary;
 * the row lock is what serialises concurrent first requests so they cannot
 * open two different windows.
 */
const lockAnchoredWindow = async ({ userId, feature, period, now, transaction }) => {
  await sequelize.query(
    `INSERT INTO \`usage_windows\`
       (\`user_id\`, \`feature\`, \`period\`, \`period_start\`, \`created_at\`, \`updated_at\`)
     VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
     ON DUPLICATE KEY UPDATE \`id\` = \`id\``,
    { replacements: [userId, feature, period, now.toISOString()], transaction },
  );

  const rows = await sequelize.query(
    `SELECT \`id\`, \`period_start\`
       FROM \`usage_windows\`
      WHERE \`user_id\` = ? AND \`feature\` = ? AND \`period\` = ?
      FOR UPDATE`,
    { replacements: [userId, feature, period], transaction, type: sequelize.QueryTypes.SELECT },
  );

  const row = rows[0];
  const anchor = new Date(row.period_start);
  const start = advancePeriodStart(period, anchor, now);

  if (start.getTime() !== anchor.getTime()) {
    await sequelize.query(
      'UPDATE `usage_windows` SET `period_start` = ?, `updated_at` = CURRENT_TIMESTAMP WHERE `id` = ?',
      { replacements: [start.toISOString(), row.id], transaction },
    );
  }

  return start;
};

/** Locks daily → monthly (consistent order) and returns the current metas. */
const lockAnchoredMetas = async ({ userId, feature, periods, now, transaction }) => {
  const metas = [];
  for (const period of PERIOD_ORDER.filter((entry) => periods.includes(entry))) {
    if (period === PERIODS.LIFETIME) {
      metas.push(getPeriodMeta(period, now));
      continue;
    }
    const start = await lockAnchoredWindow({ userId, feature, period, now, transaction });
    metas.push({ period, periodStart: start.toISOString(), resetsAt: periodEndFor(period, start) });
  }
  return metas;
};

const quotaError = (context, periods, quantity) => {
  const exhausted = periods.filter((entry) => !entry.unlimited && entry.used + quantity > entry.limit);
  const labels = exhausted.map((entry) => `${entry.period} limit (${entry.used}/${entry.limit})`).join(', ');
  const nextReset = exhausted
    .map((entry) => entry.resetsAt)
    .filter(Boolean)
    .sort((a, b) => a - b)[0] || null;

  return usageLimitExceeded(
    `Usage limit reached for ${context.feature}: ${labels}.`,
    {
      feature: context.feature,
      plan: { code: context.plan.code, name: context.plan.name },
      periods: exhausted.map((entry) => ({
        period: entry.period,
        limit: entry.limit,
        used: entry.used,
        remaining: entry.remaining,
        resetsAt: entry.resetsAt,
      })),
      resetsAt: nextReset,
    },
  );
};

/**
 * Charges usage at successful execution completion. This is a short-lived,
 * single-step consume (no long-held reservation): a retry with the same
 * idempotency key returns the original outcome.
 *
 * All applicable period counters are locked and validated in one transaction,
 * together with the progressive-throttle state check and streak advance. If
 * either check fails, the whole transaction rolls back — including the
 * idempotency log row — so no partial usage or streak advance is recorded.
 */
const consumeUsage = async ({
  userId,
  feature,
  quantity = 1,
  requestKey,
  now = new Date(),
  metadata = null,
}) => {
  const normalizedFeature = normalizeFeature(feature);
  const normalizedQuantity = normalizeQuantity(quantity);
  const normalizedKey = normalizeRequestKey(requestKey);
  const context = await resolveFeatureContext(userId, normalizedFeature, { now });

  const runTransaction = () => sequelize.transaction(async (transaction) => {
    // Anchored windows must be resolved under lock so two concurrent first
    // requests agree on one window start. Calendar mode stays a pure function.
    const metas = anchoredMode()
      ? await lockAnchoredMetas({
        userId,
        feature: normalizedFeature,
        periods: context.periods,
        now,
        transaction,
      })
      : getPeriodMetas(context.periods, now);

    const log = await UsageLog.create({
      userId,
      subscriptionId: context.subscription.id,
      feature: normalizedFeature,
      quantity: normalizedQuantity,
      requestKey: normalizedKey,
      status: 'consumed',
      dailyPeriodStart: metas.find((meta) => meta.period === PERIODS.DAILY)?.periodStart || null,
      monthlyPeriodStart: metas.find((meta) => meta.period === PERIODS.MONTHLY)?.periodStart || null,
      lifetimePeriodStart: metas.find((meta) => meta.period === PERIODS.LIFETIME)?.periodStart || null,
      metadata,
    }, { transaction });

    // The idempotency row is inserted before the throttle check on purpose: a
    // replay of a request that already succeeded must return the original
    // outcome even while the cooldown that request created is still active.
    const throttle = await throttleService.begin({
      userId,
      feature: normalizedFeature,
      planId: context.plan.id,
      plan: context.plan,
      now,
      transaction,
    });

    const counterMap = {};
    for (const meta of quarantineFirst(metas)) {
      await upsertCounter({
        userId,
        feature: normalizedFeature,
        period: meta.period,
        periodStart: meta.periodStart,
        transaction,
      });

      const locked = await lockCounter({
        userId,
        feature: normalizedFeature,
        period: meta.period,
        periodStart: meta.periodStart,
        transaction,
      });

      counterMap[meta.period] = { id: locked?.id, used: Number(locked?.used || 0) };
    }

    const periods = buildPeriodState(context.limits, metas, counterMap);
    const exhausted = periods.filter((entry) => !entry.unlimited && entry.used + normalizedQuantity > entry.limit);
    if (exhausted.length) throw quotaError(context, periods, normalizedQuantity);

    for (const meta of quarantineFirst(metas)) {
      await incrementCounter({
        id: counterMap[meta.period].id,
        quantity: normalizedQuantity,
        transaction,
      });
      // Keep the local view in sync for the response within this transaction.
      counterMap[meta.period].used += normalizedQuantity;
    }

    // Quota consumption succeeded, so this is a billable success. The streak
    // advance and cooldown are committed atomically with the quota charge.
    const throttleResult = await throttleService.complete({
      userId,
      feature: normalizedFeature,
      throttle,
      now,
      transaction,
    });

    return {
      replayed: false,
      log: serializeLog(log),
      usage: buildFeatureResponse(context, metas, counterMap),
      throttle: throttleResult,
    };
  });

  let attempt = 0;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    try {
      return await runTransaction();
    } catch (error) {
      if (isDuplicate(error)) {
        const existing = await UsageLog.findOne({
          where: { userId, requestKey: normalizedKey },
        });
        if (existing) {
          if (existing.feature !== normalizedFeature || Number(existing.quantity) !== normalizedQuantity) {
            throw conflict('This idempotency key was already used for a different request.');
          }
          return {
            replayed: true,
            log: serializeLog(existing),
            usage: await getFeatureUsage(userId, normalizedFeature, { now }),
            // A replay never advances the streak; report the current state.
            throttle: await throttleService.getThrottleStatus(userId, normalizedFeature, { now }),
          };
        }
      }

      if (isTransient(error) && attempt < 2) {
        attempt += 1;
        await new Promise((resolve) => { setTimeout(resolve, 25 * attempt); });
        continue;
      }

      throw error;
    }
  }
};

/**
 * Reservation/finalization helper for long-running server-side operations.
 *
 * 1. Preflight (reservation): fail fast if a cooldown is already active.
 * 2. Run the external operation — no database transaction or row lock is held.
 * 3. Finalize: consumeUsage re-checks everything atomically and advances the
 *    streak only after the quota charge succeeds.
 *
 * If the operation fails, nothing was charged or advanced, so there is nothing
 * to release. A concurrent second request may do wasted external work, but the
 * finalization transaction guarantees only one can advance the streak.
 */
const consumeAfterOperation = async ({
  userId,
  feature,
  quantity = 1,
  requestKey,
  now = new Date(),
  metadata = null,
  operation,
}) => {
  if (typeof operation !== 'function') {
    throw badRequest('A billable operation is required.');
  }

  const normalizedFeature = normalizeFeature(feature);
  await throttleService.assertAvailable({ userId, feature: normalizedFeature, now });
  const result = await operation();
  const consumption = await consumeUsage({
    userId,
    feature: normalizedFeature,
    quantity,
    requestKey,
    now: new Date(),
    metadata,
  });

  return { result, ...consumption };
};

/**
 * Compensating reversal for a trusted server flow (support/refund/failure).
 * It never rewrites the original row's quantity; it marks it reversed and
 * appends a separate ledger entry. Idempotent by request key.
 */
const reverseUsage = async ({
  userId,
  usageLogId,
  requestKey,
  reason = null,
  now = new Date(),
}) => {
  const normalizedKey = normalizeRequestKey(requestKey || `reversal:${usageLogId}`);

  const result = await sequelize.transaction(async (transaction) => {
    const original = await UsageLog.findOne({
      where: { id: usageLogId, userId },
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!original) throw notFound('Usage record not found');
    if (original.status === 'reversal') throw badRequest('A reversal entry cannot be reversed.');

    if (original.status === 'reversed') {
      const existing = await UsageLog.findOne({ where: { reversalOfId: original.id }, transaction });
      return {
        replayed: true,
        log: serializeLog(original),
        reversal: existing ? serializeLog(existing) : null,
        feature: original.feature,
      };
    }

    const periods = [
      { period: PERIODS.DAILY, periodStart: original.dailyPeriodStart },
      { period: PERIODS.MONTHLY, periodStart: original.monthlyPeriodStart },
      { period: PERIODS.LIFETIME, periodStart: original.lifetimePeriodStart },
    ].filter((entry) => entry.periodStart);

    for (const entry of periods) {
      await sequelize.query(
        `UPDATE \`usage_counters\`
            SET \`used\` = GREATEST(CAST(\`used\` AS SIGNED) - ?, 0),
                \`updated_at\` = CURRENT_TIMESTAMP
          WHERE \`user_id\` = ? AND \`feature\` = ? AND \`period\` = ? AND \`period_start\` = ?`,
        {
          replacements: [original.quantity, userId, original.feature, entry.period, entry.periodStart],
          transaction,
        },
      );
    }

    await original.update({ status: 'reversed' }, { transaction });

    const reversal = await UsageLog.create({
      userId,
      subscriptionId: original.subscriptionId,
      feature: original.feature,
      quantity: original.quantity,
      requestKey: normalizedKey,
      status: 'reversal',
      reversalOfId: original.id,
      dailyPeriodStart: original.dailyPeriodStart,
      monthlyPeriodStart: original.monthlyPeriodStart,
      lifetimePeriodStart: original.lifetimePeriodStart,
      metadata: reason ? { reason: String(reason).slice(0, 255) } : null,
    }, { transaction });

    return {
      replayed: false,
      log: serializeLog(original),
      reversal: serializeLog(reversal),
      feature: original.feature,
    };
  });

  // Read after commit so the response reflects the decremented counters.
  result.usage = await getFeatureUsage(userId, result.feature, { now });
  delete result.feature;
  return result;
};

const getUsageHistory = async (userId, {
  page = 1,
  pageSize = 20,
  feature,
  status,
  from,
  to,
} = {}) => {
  const where = { userId };
  if (feature) where.feature = normalizeFeature(feature);
  if (status) where.status = status;
  if (from || to) {
    where.createdAt = {
      ...(from ? { [Op.gte]: from } : {}),
      ...(to ? { [Op.lte]: to } : {}),
    };
  }

  const result = await UsageLog.findAndCountAll({
    where,
    order: [['createdAt', 'DESC'], ['id', 'DESC']],
    offset: (page - 1) * pageSize,
    limit: pageSize,
  });

  return {
    items: result.rows.map(serializeLog),
    pagination: {
      page,
      pageSize,
      total: result.count,
      totalPages: Math.ceil(result.count / pageSize),
    },
  };
};

module.exports = {
  getCurrentUsage,
  getFeatureUsage,
  getUsageSummary,
  checkAvailability,
  consumeUsage,
  consumeAfterOperation,
  reverseUsage,
  getUsageHistory,
  serializeLog,
};
