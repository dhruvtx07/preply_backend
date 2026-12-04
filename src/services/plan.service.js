const { Op } = require('sequelize');
const { Plan, PlanLimit, PlanThrottleSetting } = require('../models');
const { config } = require('../config/env');
const { logger } = require('../utils/logger');

/**
 * Progressive throttling is reserved for auth recovery/verification routes in
 * runtime. Product features (ai_request, image_generation, file_export, api_call)
 * enforce plan quota limits and usage consumption only (kept enabled in test env
 * for the throttle engine test suite).
 */
const FREE_THROTTLE = {
  enabled: config.isTest,
  strategy: 'progressive',
  resetPolicy: 'idle',
  baseDelaySeconds: 60,
  multiplier: 2,
  maxDelaySeconds: 960,
  resetAfterSeconds: 3600,
  features: ['ai_request', 'image_generation', 'file_export', 'api_call'],
};

/**
 * Baseline plan catalogue. It lives in the service layer (not controllers),
 * and the seeder uses it so every environment gets the same starting config.
 * Unlimited is represented by `limit: null`; zero means no usage allowed.
 */
const DEFAULT_PLANS = [
  {
    code: 'FREE',
    name: 'Free',
    description: 'Starter quota for every new account.',
    price: 0,
    currency: 'INR',
    billingInterval: 'none',
    isDefault: true,
    sortOrder: 1,
    limits: [
      { feature: 'ai_request', period: 'daily', limit: 5 },
      { feature: 'ai_request', period: 'monthly', limit: 50 },
      { feature: 'image_generation', period: 'daily', limit: 2 },
      { feature: 'image_generation', period: 'monthly', limit: 10 },
      { feature: 'file_export', period: 'monthly', limit: 20 },
      { feature: 'api_call', period: 'daily', limit: 100 },
      { feature: 'api_call', period: 'monthly', limit: 1000 },
    ],
    throttle: FREE_THROTTLE,
  },
  {
    code: 'PRO',
    name: 'Pro',
    description: 'Higher quotas for regular use.',
    price: 499,
    currency: 'INR',
    billingInterval: 'month',
    isDefault: false,
    sortOrder: 2,
    limits: [
      { feature: 'ai_request', period: 'daily', limit: 100 },
      { feature: 'ai_request', period: 'monthly', limit: 2000 },
      { feature: 'image_generation', period: 'daily', limit: 50 },
      { feature: 'image_generation', period: 'monthly', limit: 500 },
      { feature: 'file_export', period: 'monthly', limit: 500 },
      { feature: 'api_call', period: 'daily', limit: 5000 },
      { feature: 'api_call', period: 'monthly', limit: 50000 },
    ],
  },
  {
    code: 'PREMIUM',
    name: 'Premium',
    description: 'Maximum quotas, including unlimited lifetime exports.',
    price: 1499,
    currency: 'INR',
    billingInterval: 'month',
    isDefault: false,
    sortOrder: 3,
    limits: [
      { feature: 'ai_request', period: 'daily', limit: 500 },
      { feature: 'ai_request', period: 'monthly', limit: 10000 },
      { feature: 'image_generation', period: 'daily', limit: 200 },
      { feature: 'image_generation', period: 'monthly', limit: 3000 },
      { feature: 'file_export', period: 'monthly', limit: 5000 },
      { feature: 'file_export', period: 'lifetime', limit: null }, // unlimited
      { feature: 'api_call', period: 'daily', limit: 25000 },
      { feature: 'api_call', period: 'monthly', limit: 500000 },
    ],
  },
];

const serializeLimit = (limit) => ({
  feature: limit.feature,
  period: limit.period,
  limit: limit.limitValue === null ? null : Number(limit.limitValue),
  unlimited: limit.limitValue === null,
});

const serializePlan = (plan, limits = null) => ({
  code: plan.code,
  name: plan.name,
  description: plan.description,
  price: Number(plan.price),
  currency: plan.currency,
  billingInterval: plan.billingInterval,
  isDefault: Boolean(plan.isDefault),
  sortOrder: plan.sortOrder,
  ...(limits ? { limits: limits.map(serializeLimit) } : {}),
});

/** Turns rows into the entitlement map stored on subscriptions. */
const toEntitlements = (limits) => limits.reduce((out, limit) => {
  if (!out[limit.feature]) out[limit.feature] = {};
  out[limit.feature][limit.period] = limit.limitValue === null ? null : Number(limit.limitValue);
  return out;
}, {});

const getPlanById = async (id, { transaction } = {}) => {
  const plan = await Plan.findByPk(id, { transaction });
  if (!plan) return null;
  return plan;
};

const getPlanByCode = async (code, { transaction } = {}) => Plan.findOne({
  where: { code: String(code).toUpperCase() },
  transaction,
});

const getActivePlanByCode = async (code, { transaction } = {}) => Plan.findOne({
  where: { code: String(code).toUpperCase(), status: 'active' },
  transaction,
});

const getDefaultPlan = async ({ transaction } = {}) => Plan.findOne({
  where: { isDefault: true, status: 'active' },
  transaction,
});

const getPlanLimits = async (planId, { transaction } = {}) => {
  const limits = await PlanLimit.findAll({
    where: { planId },
    order: [['feature', 'ASC'], ['period', 'ASC']],
    transaction,
  });
  return limits.map((limit) => (limit.get ? limit.get({ plain: true }) : limit));
};

const getEntitlements = async (planId, { transaction } = {}) =>
  toEntitlements(await getPlanLimits(planId, { transaction }));

const listPlans = async () => {
  const plans = await Plan.findAll({
    where: { status: 'active' },
    order: [['sortOrder', 'ASC'], ['id', 'ASC']],
  });

  return Promise.all(plans.map(async (plan) => {
    const limits = await getPlanLimits(plan.id);
    return serializePlan(plan, limits);
  }));
};

/** Upserts one throttle row per configured feature for a plan. */
const upsertThrottleSettings = async (plan, definition, { transaction } = {}) => {
  const throttle = definition.throttle;
  if (!throttle) return 0;

  let seeded = 0;
  for (const feature of throttle.features) {
    await PlanThrottleSetting.upsert({
      planId: plan.id,
      feature,
      enabled: throttle.enabled,
      strategy: throttle.strategy,
      resetPolicy: throttle.resetPolicy,
      baseDelaySeconds: throttle.baseDelaySeconds,
      multiplier: throttle.multiplier,
      maxDelaySeconds: throttle.maxDelaySeconds,
      resetAfterSeconds: throttle.resetAfterSeconds,
    }, { transaction });
    seeded += 1;
  }
  return seeded;
};

/**
 * Idempotent baseline seeding. Existing plans are updated to the catalogue
 * values and limits are upserted; extra admin-created limits/plans are left
 * untouched. Paid subscribers keep their snapshot, so this cannot silently
 * change purchased entitlements.
 */
const seedDefaultPlans = async ({ transaction } = {}) => {
  let created = 0;
  let updated = 0;

  for (const definition of DEFAULT_PLANS) {
    const [plan, wasCreated] = await Plan.findOrCreate({
      where: { code: definition.code },
      defaults: {
        code: definition.code,
        name: definition.name,
        description: definition.description,
        price: definition.price,
        currency: definition.currency,
        billingInterval: definition.billingInterval,
        status: 'active',
        isDefault: definition.isDefault,
        sortOrder: definition.sortOrder,
      },
      transaction,
    });

    if (wasCreated) created += 1;
    else {
      await plan.update({
        name: definition.name,
        description: definition.description,
        price: definition.price,
        currency: definition.currency,
        billingInterval: definition.billingInterval,
        status: 'active',
        isDefault: definition.isDefault,
        sortOrder: definition.sortOrder,
      }, { transaction });
      updated += 1;
    }

    for (const limit of definition.limits) {
      await PlanLimit.upsert({
        planId: plan.id,
        feature: limit.feature,
        period: limit.period,
        limitValue: limit.limit,
      }, { transaction });
    }

    await upsertThrottleSettings(plan, definition, { transaction });
  }

  // Exactly one default plan: clear the flag on every other row.
  const defaultCodes = DEFAULT_PLANS.filter((plan) => plan.isDefault).map((plan) => plan.code);
  await Plan.update(
    { isDefault: false },
    { where: { code: { [Op.notIn]: defaultCodes } }, transaction },
  );

  logger.info(`🌱 Plans seeded (${created} created, ${updated} updated)`);
  return { created, updated };
};

/**
 * Dedicated seeder entry point for the throttle configuration. It is
 * idempotent and only touches plans that declare a `throttle` block.
 */
const seedDefaultThrottleSettings = async ({ transaction } = {}) => {
  let seeded = 0;

  for (const definition of DEFAULT_PLANS.filter((plan) => plan.throttle)) {
    const plan = await Plan.findOne({ where: { code: definition.code }, transaction });
    if (!plan) continue;
    seeded += await upsertThrottleSettings(plan, definition, { transaction });
  }

  logger.info(`🌱 Throttle settings seeded (${seeded} rows)`);
  return { seeded };
};

module.exports = {
  DEFAULT_PLANS,
  FREE_THROTTLE,
  serializePlan,
  serializeLimit,
  toEntitlements,
  getPlanById,
  getPlanByCode,
  getActivePlanByCode,
  getDefaultPlan,
  getPlanLimits,
  getEntitlements,
  listPlans,
  seedDefaultPlans,
  seedDefaultThrottleSettings,
};
