const crypto = require('crypto');
const { resetDatabase, disableThrottling } = require('./helpers/db');
const { postWithHeaders, get, assertSuccess, assertError } = require('./helpers/api');
const { createVerifiedUser, login } = require('./helpers/fixtures');
const { Plan, PlanLimit, UsageCounter, UsageLog } = require('../models');
const usageService = require('../services/usage.service');

// These tests isolate quota semantics; progressive cooldown is covered in
// throttle.test.js and would otherwise reject rapid consecutive consumes.
beforeEach(async () => {
  await resetDatabase();
  await disableThrottling();
});

const freePlan = () => Plan.findOne({ where: { code: 'FREE' } });

const setLimit = async (feature, period, value) => {
  const plan = await freePlan();
  await PlanLimit.update(
    { limitValue: value },
    { where: { planId: plan.id, feature, period } },
  );
};

const consume = (userId, feature, quantity, requestKey, now) => usageService.consumeUsage({
  userId,
  feature,
  quantity,
  requestKey: requestKey || `key_${crypto.randomUUID()}`,
  now,
});

const used = async (userId, feature, period) => {
  const row = await UsageCounter.findOne({
    where: { userId, feature, period },
    order: [['periodStart', 'DESC']],
  });
  return row ? Number(row.used) : 0;
};

describe('usage summary and centralized consumption API', () => {
  it('returns the current summary in the project response envelope', async () => {
    const user = await createVerifiedUser();
    const { accessCookie } = await login(user);

    const res = await get('/usage', accessCookie);
    const body = assertSuccess(res, 200);

    expect(body.data.plan.code).toBe('FREE');
    expect(body.data.features.ai_request.daily.limit).toBe(5);
    expect(body.data.features.ai_request.daily.used).toBe(0);
    expect(body.data.features.ai_request.daily.remaining).toBe(5);
    expect(body.data.features.ai_request.monthly.limit).toBe(50);
    expect(body.data.features.ai_request.daily.resetsAt).toMatch(/T/);
    expect(body.meta.path).toBe('/api/v1/usage');
  });

  it('consumes usage and replays the same idempotency key without double charging', async () => {
    const user = await createVerifiedUser();
    const { accessCookie } = await login(user);
    const key = `consume_${crypto.randomUUID()}`;

    const first = await postWithHeaders('/usage/consume', { feature: 'ai_request', quantity: 2 }, {
      Cookie: accessCookie,
      'Idempotency-Key': key,
    });
    const firstBody = assertSuccess(first, 200);
    expect(firstBody.data.replayed).toBe(false);
    expect(firstBody.data.usage.periods.daily.used).toBe(2);
    expect(firstBody.data.usage.periods.monthly.used).toBe(2);

    const replay = await postWithHeaders('/usage/consume', { feature: 'ai_request', quantity: 2 }, {
      Cookie: accessCookie,
      'Idempotency-Key': key,
    });
    const replayBody = assertSuccess(replay, 200);
    expect(replayBody.data.replayed).toBe(true);
    expect(replayBody.data.usage.periods.daily.used).toBe(2);
    expect(await UsageLog.count({ where: { userId: user.publicUser.id } })).toBe(1);

    const different = await postWithHeaders('/usage/consume', { feature: 'file_export', quantity: 2 }, {
      Cookie: accessCookie,
      'Idempotency-Key': key,
    });
    assertError(different, 409, 'CONFLICT');
  });

  it('rejects invalid quantities through the existing validation envelope', async () => {
    const user = await createVerifiedUser();
    const { accessCookie } = await login(user);

    const res = await postWithHeaders('/usage/consume', { feature: 'ai_request', quantity: 0 }, {
      Cookie: accessCookie,
    });
    const body = assertError(res, 400, 'BAD_REQUEST');
    expect(body.error.details.some((detail) => detail.field === 'quantity')).toBe(true);
  });

  it('paginates usage history', async () => {
    const user = await createVerifiedUser();
    const { accessCookie } = await login(user);

    for (const quantity of [1, 1, 1]) {
      const res = await postWithHeaders('/usage/consume', { feature: 'ai_request', quantity }, {
        Cookie: accessCookie,
        'Idempotency-Key': `history_${crypto.randomUUID()}`,
      });
      assertSuccess(res, 200);
    }

    const page = await get('/usage/history?page=1&pageSize=2', accessCookie);
    const body = assertSuccess(page, 200);
    expect(body.data.items).toHaveLength(2);
    expect(body.data.pagination.total).toBe(3);
    expect(body.data.pagination.totalPages).toBe(2);

    const invalid = await get('/usage/history?pageSize=500', accessCookie);
    assertError(invalid, 400, 'BAD_REQUEST');
  });
});

describe('daily / monthly / lifetime quota enforcement', () => {
  it('blocks consumption when the daily quota is exhausted, without touching monthly', async () => {
    const user = await createVerifiedUser();
    const userId = user.publicUser.id;
    const now = new Date();

    await consume(userId, 'ai_request', 5, null, now);

    await expect(consume(userId, 'ai_request', 1, null, now))
      .rejects.toMatchObject({ code: 'USAGE_LIMIT_EXCEEDED', status: 429 });

    const dailyStart = await UsageCounter.findOne({
      where: { userId, feature: 'ai_request', period: 'daily' },
      order: [['periodStart', 'DESC']],
    });
    expect(dailyStart).not.toBeNull();
    expect(await used(userId, 'ai_request', 'daily')).toBe(5);
    expect(await used(userId, 'ai_request', 'monthly')).toBe(5);
    expect(await UsageLog.count({ where: { userId, status: 'consumed' } })).toBe(1);
  });

  it('checks daily and monthly together and rolls back both when monthly is exhausted', async () => {
    const user = await createVerifiedUser();
    const userId = user.publicUser.id;
    const now = new Date();
    await setLimit('ai_request', 'daily', 100);
    await setLimit('ai_request', 'monthly', 2);

    await consume(userId, 'ai_request', 1, null, now);
    await consume(userId, 'ai_request', 1, null, now);

    await expect(consume(userId, 'ai_request', 1, null, now))
      .rejects.toMatchObject({ code: 'USAGE_LIMIT_EXCEEDED' });

    expect(await used(userId, 'ai_request', 'daily')).toBe(2);
    expect(await used(userId, 'ai_request', 'monthly')).toBe(2);
  });

  it('opens the next daily window 24h after first use, not at local midnight', async () => {
    const user = await createVerifiedUser();
    const userId = user.publicUser.id;
    await setLimit('ai_request', 'daily', 1);
    await setLimit('ai_request', 'monthly', 100);

    const firstUse = new Date('2026-11-13T18:20:00.000Z'); // 23:50 IST
    const afterMidnight = new Date('2026-11-13T18:40:00.000Z'); // 00:10 IST next day
    const nextWindow = new Date('2026-11-14T18:20:00.000Z'); // exactly 24h after first use

    await consume(userId, 'ai_request', 1, null, firstUse);
    // Crossing calendar midnight must NOT refresh the anchored window.
    await expect(consume(userId, 'ai_request', 1, null, afterMidnight))
      .rejects.toMatchObject({ code: 'USAGE_LIMIT_EXCEEDED' });
    await consume(userId, 'ai_request', 1, null, nextWindow);

    const counters = await UsageCounter.findAll({
      where: { userId, feature: 'ai_request', period: 'daily' },
      order: [['periodStart', 'ASC']],
    });
    expect(counters).toHaveLength(2);
    expect(counters.map((row) => row.periodStart)).toEqual([
      firstUse.toISOString(),
      nextWindow.toISOString(),
    ]);
    expect(counters.map((row) => Number(row.used))).toEqual([1, 1]);
    expect(await used(userId, 'ai_request', 'monthly')).toBe(2);
  });

  it('opens the next monthly window on the anchored day-of-month', async () => {
    const user = await createVerifiedUser();
    const userId = user.publicUser.id;
    await setLimit('ai_request', 'daily', 100);
    await setLimit('ai_request', 'monthly', 1);

    const firstUse = new Date('2026-11-20T10:00:00.000Z');
    const nextWindowStart = new Date('2026-12-20T10:00:00.000Z');
    const laterInNextWindow = new Date('2026-12-21T10:00:00.000Z');

    await consume(userId, 'ai_request', 1, null, firstUse);
    await expect(consume(userId, 'ai_request', 1, null, firstUse))
      .rejects.toMatchObject({ code: 'USAGE_LIMIT_EXCEEDED' });
    await consume(userId, 'ai_request', 1, null, laterInNextWindow);

    const counters = await UsageCounter.findAll({
      where: { userId, feature: 'ai_request', period: 'monthly' },
      order: [['periodStart', 'ASC']],
    });
    expect(counters).toHaveLength(2);
    // Cadence stays aligned to the first request, even after an idle month.
    expect(counters.map((row) => row.periodStart)).toEqual([
      firstUse.toISOString(),
      nextWindowStart.toISOString(),
    ]);
  });

  it('keeps fixed calendar boundaries available through USAGE_PERIOD_MODE', async () => {
    const { config } = require('../config/env');
    const originalMode = config.usage.periodMode;
    config.usage.periodMode = 'calendar';

    try {
      const user = await createVerifiedUser();
      const userId = user.publicUser.id;
      await setLimit('ai_request', 'daily', 1);
      await setLimit('ai_request', 'monthly', 100);

      const beforeMidnight = new Date('2026-11-13T18:20:00.000Z'); // 23:50 IST
      const afterMidnight = new Date('2026-11-13T18:40:00.000Z'); // 00:10 IST

      await consume(userId, 'ai_request', 1, null, beforeMidnight);
      // In calendar mode the same instant after local midnight is a NEW window.
      await consume(userId, 'ai_request', 1, null, afterMidnight);

      const counters = await UsageCounter.findAll({
        where: { userId, feature: 'ai_request', period: 'daily' },
        order: [['periodStart', 'ASC']],
      });
      expect(counters.map((row) => row.periodStart)).toEqual(['2026-11-13', '2026-11-14']);
    } finally {
      config.usage.periodMode = originalMode;
    }
  });

  it('keeps daily counters independent per feature', async () => {
    const user = await createVerifiedUser();
    const userId = user.publicUser.id;
    const now = new Date();

    await consume(userId, 'ai_request', 5, null, now);
    await consume(userId, 'file_export', 1, null, now);

    expect(await used(userId, 'ai_request', 'daily')).toBe(5);
    expect(await used(userId, 'file_export', 'monthly')).toBe(1);
  });

  it('handles quantity greater than one without partial increments on failure', async () => {
    const user = await createVerifiedUser();
    const userId = user.publicUser.id;
    const now = new Date();

    await consume(userId, 'ai_request', 3, null, now);
    await expect(consume(userId, 'ai_request', 3, null, now))
      .rejects.toMatchObject({ code: 'USAGE_LIMIT_EXCEEDED' });

    expect(await used(userId, 'ai_request', 'daily')).toBe(3);
    expect(await UsageLog.count({ where: { userId } })).toBe(1);
  });

  it('distinguishes zero (none allowed) from unlimited (null)', async () => {
    const user = await createVerifiedUser();
    const userId = user.publicUser.id;
    const now = new Date();

    await setLimit('ai_request', 'daily', 0);
    await expect(consume(userId, 'ai_request', 1, null, now))
      .rejects.toMatchObject({ code: 'USAGE_LIMIT_EXCEEDED' });

    let usage = await usageService.getFeatureUsage(userId, 'ai_request', { now });
    expect(usage.periods.daily.limit).toBe(0);
    expect(usage.periods.daily.remaining).toBe(0);

    await setLimit('ai_request', 'daily', null);
    await setLimit('ai_request', 'monthly', null);
    const result = await consume(userId, 'ai_request', 25, null, now);

    expect(result.usage.periods.daily.unlimited).toBe(true);
    expect(result.usage.periods.daily.limit).toBeNull();
    expect(result.usage.periods.daily.remaining).toBeNull();
    expect(result.usage.periods.daily.used).toBe(25);
  });

  it('reverses a consumption with a compensating ledger entry, idempotently', async () => {
    const user = await createVerifiedUser();
    const userId = user.publicUser.id;
    const now = new Date();

    const result = await consume(userId, 'ai_request', 2, null, now);
    const logId = result.log.id;
    expect(await used(userId, 'ai_request', 'daily')).toBe(2);

    const reversal = await usageService.reverseUsage({ userId, usageLogId: logId });
    expect(reversal.replayed).toBe(false);
    expect(reversal.log.status).toBe('reversed');
    expect(reversal.reversal.status).toBe('reversal');
    expect(await used(userId, 'ai_request', 'daily')).toBe(0);

    const replay = await usageService.reverseUsage({ userId, usageLogId: logId });
    expect(replay.replayed).toBe(true);
    expect(await UsageLog.count({ where: { userId, status: 'reversal' } })).toBe(1);
  });
});

describe('quota exceeded API contract', () => {
  it('returns 429 USAGE_LIMIT_EXCEEDED with period, limit, used and reset details', async () => {
    const user = await createVerifiedUser();
    const { accessCookie } = await login(user);

    const okRes = await postWithHeaders('/usage/consume', { feature: 'ai_request', quantity: 5 }, {
      Cookie: accessCookie,
      'Idempotency-Key': `limit_${crypto.randomUUID()}`,
    });
    assertSuccess(okRes, 200);

    const res = await postWithHeaders('/usage/consume', { feature: 'ai_request', quantity: 1 }, {
      Cookie: accessCookie,
      'Idempotency-Key': `limit_${crypto.randomUUID()}`,
    });
    const body = assertError(res, 429, 'USAGE_LIMIT_EXCEEDED');

    expect(body.error.details.feature).toBe('ai_request');
    expect(body.error.details.plan.code).toBe('FREE');
    expect(body.error.details.periods[0]).toMatchObject({
      period: 'daily',
      limit: 5,
      used: 5,
      remaining: 0,
    });
    expect(body.error.details.periods[0].resetsAt).toMatch(/T/);
  });
});
