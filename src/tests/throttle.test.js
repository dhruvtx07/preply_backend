const crypto = require('crypto');
const { resetDatabase } = require('./helpers/db');
const { postWithHeaders, get, assertSuccess, assertError } = require('./helpers/api');
const { createVerifiedUser, login } = require('./helpers/fixtures');
const {
  Plan,
  PlanLimit,
  PlanThrottleSetting,
  UserThrottleState,
  UsageCounter,
  UsageLog,
} = require('../models');
const usageService = require('../services/usage.service');
const subscriptionService = require('../services/subscription.service');

beforeEach(resetDatabase);

const freePlan = () => Plan.findOne({ where: { code: 'FREE' } });

const setFreeLimit = async (feature, period, value) => {
  const plan = await freePlan();
  await PlanLimit.update(
    { limitValue: value },
    { where: { planId: plan.id, feature, period } },
  );
};

const setFreeThrottle = async (feature, values) => {
  const plan = await freePlan();
  await PlanThrottleSetting.update(values, { where: { planId: plan.id, feature } });
};

const consume = (userId, feature, { now, quantity = 1, requestKey } = {}) => usageService.consumeUsage({
  userId,
  feature,
  quantity,
  requestKey: requestKey || `key_${crypto.randomUUID()}`,
  now: now || new Date(),
});

const stateFor = (userId, feature) => UserThrottleState.findOne({ where: { userId, feature } });

const used = async (userId, feature, period) => {
  const row = await UsageCounter.findOne({
    where: { userId, feature, period },
    order: [['periodStart', 'DESC']],
  });
  return row ? Number(row.used) : 0;
};

const iso = (value) => new Date(value).toISOString();

describe('progressive throttle state and cooldown ladder', () => {
  it('applies 60/120/240/480/960 seconds to consecutive successes and then caps', async () => {
    const user = await createVerifiedUser();
    const userId = user.publicUser.id;
    await setFreeLimit('ai_request', 'daily', 100);

    const start = new Date('2026-11-21T10:00:00.000Z');
    const expected = [60, 120, 240, 480, 960, 960];
    let now = start;

    for (let index = 0; index < expected.length; index += 1) {
      const result = await consume(userId, 'ai_request', { now });
      const streak = index + 1;

      expect(result.throttle).toMatchObject({
        enabled: true,
        advanced: true,
        consecutiveSuccesses: streak,
        cooldownSeconds: expected[index],
      });
      expect(result.throttle.nextAllowedAt)
        .toBe(new Date(now.getTime() + expected[index] * 1000).toISOString());

      const state = await stateFor(userId, 'ai_request');
      expect(Number(state.consecutiveSuccesses)).toBe(streak);
      expect(iso(state.nextAllowedAt))
        .toBe(new Date(now.getTime() + expected[index] * 1000).toISOString());

      now = new Date(now.getTime() + expected[index] * 1000);
    }
  });

  it('rejects an active cooldown without consuming quota or extending state', async () => {
    const user = await createVerifiedUser();
    const userId = user.publicUser.id;
    await setFreeLimit('ai_request', 'daily', 100);

    const start = new Date('2026-11-21T10:00:00.000Z');
    await consume(userId, 'ai_request', { now: start });
    const before = await stateFor(userId, 'ai_request');

    await expect(consume(userId, 'ai_request', {
      now: new Date(start.getTime() + 10_000),
    })).rejects.toMatchObject({
      code: 'PROGRESSIVE_THROTTLE_ACTIVE',
      status: 429,
      details: {
        feature: 'ai_request',
        retryAfterSeconds: 50,
      },
    });

    const after = await stateFor(userId, 'ai_request');
    expect(Number(after.consecutiveSuccesses)).toBe(1);
    expect(iso(after.nextAllowedAt)).toBe(iso(before.nextAllowedAt));
    expect(await used(userId, 'ai_request', 'daily')).toBe(1);
    expect(await UsageLog.count({ where: { userId, feature: 'ai_request' } })).toBe(1);
  });

  it('returns the API 429 envelope with nextAllowedAt, retryAfterSeconds and Retry-After', async () => {
    const user = await createVerifiedUser();
    const { accessCookie } = await login(user);

    const first = await postWithHeaders('/usage/consume', { feature: 'ai_request', quantity: 1 }, {
      Cookie: accessCookie,
      'Idempotency-Key': `first_${crypto.randomUUID()}`,
    });
    assertSuccess(first, 200);

    const blocked = await postWithHeaders('/usage/consume', { feature: 'ai_request', quantity: 1 }, {
      Cookie: accessCookie,
      'Idempotency-Key': `blocked_${crypto.randomUUID()}`,
    });
    const body = assertError(blocked, 429, 'PROGRESSIVE_THROTTLE_ACTIVE');

    expect(body.error.details.feature).toBe('ai_request');
    expect(body.error.details.nextAllowedAt).toMatch(/T/);
    expect(body.error.details.retryAfterSeconds).toBeGreaterThan(0);
    expect(blocked.headers['retry-after']).toBe(String(body.error.details.retryAfterSeconds));

    const status = await get('/usage/ai_request/throttle', accessCookie);
    const statusBody = assertSuccess(status, 200);
    expect(statusBody.data.enabled).toBe(true);
    expect(statusBody.data.throttleActive).toBe(true);
    expect(statusBody.data.consecutiveSuccesses).toBe(1);
  });
});

describe('idle reset policy', () => {
  it('resets the effective streak after the idle interval and applies the base cooldown', async () => {
    const user = await createVerifiedUser();
    const userId = user.publicUser.id;
    await setFreeLimit('ai_request', 'daily', 100);

    const start = new Date('2026-11-21T10:00:00.000Z');
    await consume(userId, 'ai_request', { now: start });

    const afterIdle = new Date(start.getTime() + 3600 * 1000);
    const result = await consume(userId, 'ai_request', { now: afterIdle });

    expect(result.throttle.consecutiveSuccesses).toBe(1);
    expect(result.throttle.cooldownSeconds).toBe(60);
    expect(result.throttle.nextAllowedAt)
      .toBe(new Date(afterIdle.getTime() + 60 * 1000).toISOString());
  });

  it('never lets idle reset bypass an unexpired cooldown', async () => {
    const user = await createVerifiedUser();
    const userId = user.publicUser.id;
    await setFreeLimit('ai_request', 'daily', 100);
    // Idle interval shorter than the 960s max cooldown, so the final cooldown
    // is still active when the idle threshold is crossed.
    await setFreeThrottle('ai_request', { resetAfterSeconds: 900 });

    const start = new Date('2026-11-21T10:00:00.000Z');
    const expected = [60, 120, 240, 480, 960];
    let now = start;
    let lastSuccess = start;

    for (const cooldown of expected) {
      lastSuccess = now;
      await consume(userId, 'ai_request', { now });
      now = new Date(now.getTime() + cooldown * 1000);
    }

    const before = await stateFor(userId, 'ai_request');
    const idleButActive = new Date(lastSuccess.getTime() + 920 * 1000); // idle > 900, cooldown < 960

    await expect(consume(userId, 'ai_request', { now: idleButActive }))
      .rejects.toMatchObject({ code: 'PROGRESSIVE_THROTTLE_ACTIVE' });

    const after = await stateFor(userId, 'ai_request');
    expect(Number(after.consecutiveSuccesses)).toBe(5);
    expect(iso(after.nextAllowedAt)).toBe(iso(before.nextAllowedAt));
  });

  it('does not reset the streak when daily quota windows roll over', async () => {
    const user = await createVerifiedUser();
    const userId = user.publicUser.id;
    await setFreeLimit('ai_request', 'daily', 100);
    await setFreeLimit('ai_request', 'monthly', 100);
    // Longer than the 24h quota window, so only the quota window rolls.
    await setFreeThrottle('ai_request', { resetAfterSeconds: 10 * 24 * 3600 });

    const start = new Date('2026-11-21T10:00:00.000Z');
    await consume(userId, 'ai_request', { now: start });

    const nextDay = new Date(start.getTime() + 24 * 3600 * 1000);
    const result = await consume(userId, 'ai_request', { now: nextDay });

    expect(result.throttle.consecutiveSuccesses).toBe(2);
    expect(result.throttle.cooldownSeconds).toBe(120);
  });
});

describe('plan, user and feature isolation', () => {
  it('keeps throttle state independent per user', async () => {
    const firstUser = await createVerifiedUser({ email: 'first.throttle@example.com' });
    const secondUser = await createVerifiedUser({ email: 'second.throttle@example.com' });
    const now = new Date('2026-11-21T10:00:00.000Z');

    await consume(firstUser.publicUser.id, 'ai_request', { now });
    const second = await consume(secondUser.publicUser.id, 'ai_request', { now });

    expect(second.throttle.consecutiveSuccesses).toBe(1);
    expect(second.throttle.cooldownSeconds).toBe(60);
  });

  it('keeps throttle state independent per feature', async () => {
    const user = await createVerifiedUser();
    const userId = user.publicUser.id;
    const now = new Date('2026-11-21T10:00:00.000Z');

    await consume(userId, 'ai_request', { now });
    const exportResult = await consume(userId, 'file_export', { now });

    expect(exportResult.throttle.consecutiveSuccesses).toBe(1);
    expect(exportResult.throttle.cooldownSeconds).toBe(60);
    expect(Number((await stateFor(userId, 'ai_request')).consecutiveSuccesses)).toBe(1);
    expect(Number((await stateFor(userId, 'file_export')).consecutiveSuccesses)).toBe(1);
  });

  it('uses the active plan configuration, not hardcoded FREE values', async () => {
    const user = await createVerifiedUser();
    const userId = user.publicUser.id;
    const pro = await Plan.findOne({ where: { code: 'PRO' } });

    await PlanThrottleSetting.upsert({
      planId: pro.id,
      feature: 'ai_request',
      enabled: true,
      strategy: 'progressive',
      resetPolicy: 'idle',
      baseDelaySeconds: 10,
      multiplier: 3,
      maxDelaySeconds: 100,
      resetAfterSeconds: 3600,
    });
    await subscriptionService.activatePaidPlan({
      userId,
      planCode: 'PRO',
      startsAt: new Date('2026-11-20T00:00:00.000Z'),
    });

    const now = new Date('2026-11-21T10:00:00.000Z');
    const result = await consume(userId, 'ai_request', { now });

    expect(result.throttle.cooldownSeconds).toBe(10);
    expect(result.throttle.nextAllowedAt).toBe(new Date(now.getTime() + 10_000).toISOString());
  });
});

describe('disabled throttling and quota separation', () => {
  it('skips throttle checks when disabled but still enforces quotas', async () => {
    const user = await createVerifiedUser();
    const userId = user.publicUser.id;
    await setFreeThrottle('ai_request', { enabled: false });
    await setFreeLimit('ai_request', 'daily', 1);
    await setFreeLimit('ai_request', 'monthly', 100);

    const now = new Date('2026-11-21T10:00:00.000Z');
    const first = await consume(userId, 'ai_request', { now });
    expect(first.throttle.enabled).toBe(false);

    await expect(consume(userId, 'ai_request', { now }))
      .rejects.toMatchObject({ code: 'USAGE_LIMIT_EXCEEDED', status: 429 });

    expect(await stateFor(userId, 'ai_request')).toBeNull();
  });

  it('does not create state for failed validation or authentication', async () => {
    const user = await createVerifiedUser();
    const { accessCookie } = await login(user);

    const invalid = await postWithHeaders('/usage/consume', { feature: 'ai_request', quantity: 0 }, {
      Cookie: accessCookie,
    });
    assertError(invalid, 400, 'BAD_REQUEST');

    const unauthenticated = await postWithHeaders('/usage/consume', { feature: 'ai_request', quantity: 1 }, {});
    assertError(unauthenticated, 401, 'UNAUTHORIZED');

    expect(await stateFor(user.publicUser.id, 'ai_request')).toBeNull();
    expect(await UsageLog.count({ where: { userId: user.publicUser.id } })).toBe(0);
  });

  it('does not advance the streak when quota rejects the request', async () => {
    const user = await createVerifiedUser();
    const userId = user.publicUser.id;
    await setFreeLimit('ai_request', 'daily', 0);

    const now = new Date('2026-11-21T10:00:00.000Z');
    await expect(consume(userId, 'ai_request', { now }))
      .rejects.toMatchObject({ code: 'USAGE_LIMIT_EXCEEDED' });

    expect(await stateFor(userId, 'ai_request')).toBeNull();
    expect(await UsageLog.count({ where: { userId, feature: 'ai_request' } })).toBe(0);
  });
});

describe('concurrency and idempotency', () => {
  it('allows only one of many simultaneous requests to advance the streak', async () => {
    const user = await createVerifiedUser();
    const userId = user.publicUser.id;
    await setFreeLimit('ai_request', 'daily', 100);
    const now = new Date('2026-11-21T10:00:00.000Z');

    const results = await Promise.allSettled(
      Array.from({ length: 10 }, (_, index) => consume(userId, 'ai_request', {
        now,
        requestKey: `parallel_${index}_${crypto.randomUUID()}`,
      })),
    );

    const fulfilled = results.filter((result) => result.status === 'fulfilled');
    const rejected = results.filter((result) => result.status === 'rejected');

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(9);
    for (const result of rejected) {
      expect(result.reason.code).toBe('PROGRESSIVE_THROTTLE_ACTIVE');
    }

    expect(await used(userId, 'ai_request', 'daily')).toBe(1);
    expect(Number((await stateFor(userId, 'ai_request')).consecutiveSuccesses)).toBe(1);
    expect(await UsageLog.count({ where: { userId, feature: 'ai_request', status: 'consumed' } })).toBe(1);
  });

  it('preflights a long-running operation and finalizes only after it succeeds', async () => {
    const user = await createVerifiedUser();
    const userId = user.publicUser.id;
    await setFreeLimit('ai_request', 'daily', 100);

    await expect(usageService.consumeAfterOperation({
      userId,
      feature: 'ai_request',
      operation: async () => { throw new Error('external provider failed'); },
    })).rejects.toThrow('external provider failed');

    expect(await stateFor(userId, 'ai_request')).toBeNull();
    expect(await UsageLog.count({ where: { userId, feature: 'ai_request' } })).toBe(0);

    const completed = await usageService.consumeAfterOperation({
      userId,
      feature: 'ai_request',
      operation: async () => 'provider result',
    });

    expect(completed.result).toBe('provider result');
    expect(completed.throttle.consecutiveSuccesses).toBe(1);
    expect(await used(userId, 'ai_request', 'daily')).toBe(1);
  });

  it('replays a duplicate idempotency key without charging or advancing twice', async () => {
    const user = await createVerifiedUser();
    const userId = user.publicUser.id;
    await setFreeLimit('ai_request', 'daily', 100);
    const now = new Date('2026-11-21T10:00:00.000Z');
    const key = `same_${crypto.randomUUID()}`;

    const results = await Promise.allSettled([
      consume(userId, 'ai_request', { now, requestKey: key }),
      consume(userId, 'ai_request', { now, requestKey: key }),
    ]);

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(2);
    const replayFlags = results
      .filter((result) => result.status === 'fulfilled')
      .map((result) => result.value.replayed)
      .sort();
    expect(replayFlags).toEqual([false, true]);

    // The replay still works while the cooldown created by the original is active.
    const laterReplay = await consume(userId, 'ai_request', {
      now: new Date(now.getTime() + 1000),
      requestKey: key,
    });
    expect(laterReplay.replayed).toBe(true);

    expect(await used(userId, 'ai_request', 'daily')).toBe(1);
    expect(Number((await stateFor(userId, 'ai_request')).consecutiveSuccesses)).toBe(1);
    expect(await UsageLog.count({ where: { userId, feature: 'ai_request', requestKey: key } })).toBe(1);
  });
});
