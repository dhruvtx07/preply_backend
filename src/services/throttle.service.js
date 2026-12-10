const { sequelize } = require('../config/database');
const { PlanThrottleSetting } = require('../models');
const subscriptionService = require('./subscription.service');
const { normalizeFeature } = require('../utils/feature');
const { ApiError, featureNotAvailable, progressiveThrottleActive } = require('../utils/error');

const STRATEGIES = ['progressive'];
const RESET_POLICIES = ['idle', 'none'];

const STATE_COLUMNS = [
  'id',
  'user_id',
  'feature',
  'consecutive_successes',
  'last_successful_request_at',
  'next_allowed_at',
  'created_at',
  'updated_at',
].join(', ');

const configError = (message) => new ApiError(500, 'THROTTLE_CONFIG_INVALID', message);

const asDate = (value) => {
  if (value === undefined || value === null || value === '') return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
};

const asIso = (value) => {
  const date = asDate(value);
  return date ? date.toISOString() : null;
};

const asInteger = (value) => {
  const number = Number(value);
  return Number.isFinite(number) ? Math.trunc(number) : NaN;
};

/**
 * Validates one plan/feature row. Disabled rows are returned as-is because
 * their cooldown values are never used (quotas still run independently).
 */
const validateSettings = (row) => {
  const config = {
    enabled: Boolean(row.enabled),
    strategy: String(row.strategy || '').trim().toLowerCase(),
    resetPolicy: String(row.resetPolicy || '').trim().toLowerCase(),
    baseDelaySeconds: asInteger(row.baseDelaySeconds),
    multiplier: Number(row.multiplier),
    maxDelaySeconds: asInteger(row.maxDelaySeconds),
    resetAfterSeconds: asInteger(row.resetAfterSeconds),
  };

  if (!config.enabled) return config;

  if (!STRATEGIES.includes(config.strategy)) {
    throw configError(`Unsupported throttle strategy "${config.strategy}".`);
  }
  if (!RESET_POLICIES.includes(config.resetPolicy)) {
    throw configError(`Unsupported throttle reset policy "${config.resetPolicy}".`);
  }
  if (!Number.isFinite(config.baseDelaySeconds) || config.baseDelaySeconds < 1) {
    throw configError('base_delay_seconds must be a positive integer.');
  }
  if (!Number.isFinite(config.multiplier) || config.multiplier < 1) {
    throw configError('multiplier must be a number greater than or equal to 1.');
  }
  if (!Number.isFinite(config.maxDelaySeconds) || config.maxDelaySeconds < config.baseDelaySeconds) {
    throw configError('max_delay_seconds must be greater than or equal to base_delay_seconds.');
  }
  if (!Number.isFinite(config.resetAfterSeconds) || config.resetAfterSeconds < 0) {
    throw configError('reset_after_seconds must be a non-negative integer.');
  }

  return config;
};

/**
 * Progressive cooldown:
 *   min(baseDelaySeconds * multiplier^(streak - 1), maxDelaySeconds)
 *
 * Streak is clamped to at least one, so an idle-reset effective streak of 0
 * still produces the base cooldown for the next successful request.
 */
const calculateCooldown = ({ baseDelaySeconds, multiplier, maxDelaySeconds, streak }) => {
  const base = Number(baseDelaySeconds);
  const factor = Number(multiplier);
  const max = Number(maxDelaySeconds);
  const safeStreak = Math.max(1, asInteger(streak) || 1);

  if (!Number.isFinite(base) || base < 0) {
    throw configError('base_delay_seconds must be a non-negative number.');
  }
  if (!Number.isFinite(factor) || factor < 1) {
    throw configError('multiplier must be a number greater than or equal to 1.');
  }
  if (!Number.isFinite(max) || max < 0) {
    throw configError('max_delay_seconds must be a non-negative number.');
  }

  const raw = base * Math.pow(factor, safeStreak - 1);
  // Ceil so a fractional multiplier never shortens the configured delay.
  return Math.max(0, Math.ceil(Math.min(raw, max)));
};

const loadSettings = async (planId, feature, { transaction } = {}) => {
  const row = await PlanThrottleSetting.findOne({
    where: { planId, feature },
    transaction,
  });
  if (!row) return null;
  return { row, config: validateSettings(row) };
};

/**
 * Creates the state row if needed, then locks it. Concurrent first requests
 * serialize on the unique (user_id, feature) index before the FOR UPDATE read.
 */
const ensureState = async ({ userId, feature, transaction }) => {
  await sequelize.query(
    `INSERT INTO \`user_throttle_states\`
       (\`user_id\`, \`feature\`, \`consecutive_successes\`, \`created_at\`, \`updated_at\`)
     VALUES (?, ?, 0, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
     ON DUPLICATE KEY UPDATE \`id\` = \`id\``,
    { replacements: [userId, feature], transaction },
  );

  return readState({ userId, feature, transaction, lock: true });
};

const readState = async ({ userId, feature, transaction, lock = false }) => {
  const rows = await sequelize.query(
    `SELECT ${STATE_COLUMNS}
       FROM \`user_throttle_states\`
      WHERE \`user_id\` = ? AND \`feature\` = ?
      ${lock ? 'FOR UPDATE' : ''}`,
    {
      replacements: [userId, feature],
      transaction,
      type: sequelize.QueryTypes.SELECT,
    },
  );
  return rows[0] || null;
};

const serializeState = (state) => (state ? {
  id: Number(state.id),
  feature: state.feature,
  consecutiveSuccesses: Number(state.consecutive_successes || 0),
  lastSuccessfulRequestAt: asIso(state.last_successful_request_at),
  nextAllowedAt: asIso(state.next_allowed_at),
} : null);

const idleExpired = (state, config, now) => {
  if (config.resetPolicy !== 'idle') return false;
  const last = asDate(state?.last_successful_request_at);
  if (!last) return false;
  return now.getTime() - last.getTime() >= config.resetAfterSeconds * 1000;
};

/**
 * Active cooldown is evaluated before the idle policy. That ordering is
 * deliberate: an unexpired next_allowed_at can never be bypassed by idling.
 */
const evaluateCooldown = ({ state, config, now }) => {
  const next = asDate(state?.next_allowed_at);
  const storedStreak = Number(state?.consecutive_successes || 0);

  if (next && next.getTime() > now.getTime()) {
    return {
      throttled: true,
      nextAllowedAt: next.toISOString(),
      retryAfterSeconds: Math.max(1, Math.ceil((next.getTime() - now.getTime()) / 1000)),
      effectiveStreak: storedStreak,
    };
  }

  return {
    throttled: false,
    nextAllowedAt: next ? next.toISOString() : null,
    retryAfterSeconds: 0,
    effectiveStreak: idleExpired(state, config, now) ? 0 : storedStreak,
  };
};

const throttleError = ({ feature, plan, decision, state }) => progressiveThrottleActive(
  `Progressive throttle is active for ${feature}. Try again in ${decision.retryAfterSeconds} seconds.`,
  {
    feature,
    plan: plan ? { code: plan.code, name: plan.name } : null,
    nextAllowedAt: decision.nextAllowedAt,
    retryAfterSeconds: decision.retryAfterSeconds,
    consecutiveSuccesses: Number(state?.consecutive_successes || 0),
  },
);

/**
 * Reservation/preflight step. Runs inside the caller's short transaction when
 * called from consumeUsage, or standalone as an advisory check before a
 * long-running external operation. It never holds a lock across external I/O.
 */
const begin = async ({
  userId,
  feature,
  planId,
  plan = null,
  now = new Date(),
  transaction,
}) => {
  const normalizedFeature = normalizeFeature(feature);
  const settings = await loadSettings(planId, normalizedFeature, { transaction });

  if (!settings || !settings.config.enabled) {
    return {
      enabled: false,
      feature: normalizedFeature,
      plan,
      settings: null,
      state: null,
      effectiveStreak: 0,
    };
  }

  const state = await ensureState({ userId, feature: normalizedFeature, transaction });
  const decision = evaluateCooldown({ state, config: settings.config, now });

  if (decision.throttled) {
    throw throttleError({
      feature: normalizedFeature,
      plan,
      decision,
      state,
    });
  }

  return {
    enabled: true,
    feature: normalizedFeature,
    plan,
    settings: settings.config,
    state,
    effectiveStreak: decision.effectiveStreak,
  };
};

/**
 * Finalization step. Must be called only after the billable operation has
 * succeeded and before the transaction commits. A rollback (for example a
 * quota rejection) therefore discards both the quota charge and this update.
 */
const complete = async ({
  userId,
  feature,
  throttle,
  now = new Date(),
  transaction,
}) => {
  if (!throttle || !throttle.enabled) {
    return { enabled: false, advanced: false };
  }

  const normalizedFeature = throttle.feature || normalizeFeature(feature);
  const newStreak = Number(throttle.effectiveStreak || 0) + 1;
  const cooldownSeconds = calculateCooldown({
    baseDelaySeconds: throttle.settings.baseDelaySeconds,
    multiplier: throttle.settings.multiplier,
    maxDelaySeconds: throttle.settings.maxDelaySeconds,
    streak: newStreak,
  });
  const lastSuccessfulRequestAt = now;
  const nextAllowedAt = new Date(now.getTime() + cooldownSeconds * 1000);

  await sequelize.query(
    `UPDATE \`user_throttle_states\`
        SET \`consecutive_successes\` = ?,
            \`last_successful_request_at\` = ?,
            \`next_allowed_at\` = ?,
            \`updated_at\` = CURRENT_TIMESTAMP
      WHERE \`user_id\` = ? AND \`feature\` = ?`,
    {
      replacements: [newStreak, lastSuccessfulRequestAt, nextAllowedAt, userId, normalizedFeature],
      transaction,
    },
  );

  return {
    enabled: true,
    advanced: true,
    feature: normalizedFeature,
    consecutiveSuccesses: newStreak,
    cooldownSeconds,
    lastSuccessfulRequestAt: lastSuccessfulRequestAt.toISOString(),
    nextAllowedAt: nextAllowedAt.toISOString(),
  };
};

/** Read-only status for the API. Never creates a state row and never locks. */
const getThrottleStatus = async (userId, feature, { now = new Date() } = {}) => {
  const normalizedFeature = normalizeFeature(feature);
  const { subscription, plan } = await subscriptionService.ensureActiveSubscription(userId, { now });
  const entitlements = await subscriptionService.resolveEntitlements(subscription, plan);
  const limits = entitlements?.[normalizedFeature];
  if (!limits || !Object.keys(limits).length) throw featureNotAvailable(normalizedFeature);

  const settings = await loadSettings(plan.id, normalizedFeature);
  const base = {
    feature: normalizedFeature,
    plan: { code: plan.code, name: plan.name },
  };

  if (!settings || !settings.config.enabled) {
    return {
      ...base,
      enabled: false,
      strategy: null,
      resetPolicy: null,
      throttleActive: false,
      consecutiveSuccesses: 0,
      lastSuccessfulRequestAt: null,
      nextAllowedAt: null,
      retryAfterSeconds: 0,
      cooldownSeconds: 0,
    };
  }

  const state = await readState({ userId, feature: normalizedFeature });
  const decision = evaluateCooldown({ state, config: settings.config, now });

  return {
    ...base,
    enabled: true,
    strategy: settings.config.strategy,
    resetPolicy: settings.config.resetPolicy,
    throttleActive: decision.throttled,
    consecutiveSuccesses: decision.effectiveStreak,
    lastSuccessfulRequestAt: asIso(state?.last_successful_request_at),
    nextAllowedAt: decision.nextAllowedAt,
    retryAfterSeconds: decision.retryAfterSeconds,
    cooldownSeconds: decision.throttled ? decision.retryAfterSeconds : 0,
  };
};

/**
 * Advisory preflight for long-running operations. It fails fast when a
 * cooldown is already active, but the authoritative re-check happens in
 * consumeUsage at finalization time. No database lock is held while the
 * external operation runs.
 */
const assertAvailable = async ({ userId, feature, now = new Date() }) => {
  const status = await getThrottleStatus(userId, feature, { now });
  if (status.throttleActive) {
    throw progressiveThrottleActive(
      `Progressive throttle is active for ${status.feature}. Try again in ${status.retryAfterSeconds} seconds.`,
      {
        feature: status.feature,
        plan: status.plan,
        nextAllowedAt: status.nextAllowedAt,
        retryAfterSeconds: status.retryAfterSeconds,
        consecutiveSuccesses: status.consecutiveSuccesses,
      },
    );
  }
  return status;
};

/**
 * DB-backed progressive cooldown for auth recovery/verification flows
 * (verify_email, forgot_password, reset_password) stored in the existing
 * `user_throttle_states` table, configured via env (config.authThrottle).
 */
const enforceAuthThrottle = async ({ userId, feature, now = new Date() }) => {
  const { config } = require('../config/env');
  const throttleConfig = config.authThrottle;
  if (config.isTest || !throttleConfig?.enabled || !userId) {
    return { enabled: false, cooldownSeconds: 0, nextAllowedAt: null };
  }

  return sequelize.transaction(async (transaction) => {
    const state = await ensureState({ userId, feature, transaction });
    const decision = evaluateCooldown({ state, config: throttleConfig, now });

    if (decision.throttled) {
      throw progressiveThrottleActive(
        `Progressive throttle is active for ${feature}. Try again in ${decision.retryAfterSeconds} seconds.`,
        {
          feature,
          nextAllowedAt: decision.nextAllowedAt,
          retryAfterSeconds: decision.retryAfterSeconds,
          consecutiveSuccesses: decision.effectiveStreak,
        },
      );
    }

    const nextStreak = decision.effectiveStreak + 1;
    const cooldownSeconds = calculateCooldown({ ...throttleConfig, streak: nextStreak });
    const nextAllowedAt = cooldownSeconds > 0
      ? new Date(now.getTime() + cooldownSeconds * 1000)
      : null;

    await sequelize.query(
      `UPDATE user_throttle_states
       SET consecutive_successes = :nextStreak,
           last_successful_request_at = :lastAt,
           next_allowed_at = :nextAllowedAt
       WHERE id = :id`,
      {
        replacements: {
          id: state.id,
          nextStreak,
          lastAt: now,
          nextAllowedAt,
        },
        type: sequelize.QueryTypes.UPDATE,
        transaction,
      },
    );

    return {
      enabled: true,
      cooldownSeconds,
      nextAllowedAt: nextAllowedAt ? nextAllowedAt.toISOString() : null,
    };
  });
};

module.exports = {
  STRATEGIES,
  RESET_POLICIES,
  calculateCooldown,
  validateSettings,
  loadSettings,
  ensureState,
  readState,
  serializeState,
  evaluateCooldown,
  begin,
  complete,
  getThrottleStatus,
  assertAvailable,
  enforceAuthThrottle,
};
