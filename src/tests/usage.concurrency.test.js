const crypto = require('crypto');
const { resetDatabase, disableThrottling } = require('./helpers/db');
const { createVerifiedUser } = require('./helpers/fixtures');
const { Plan, PlanLimit, UsageCounter, UsageLog } = require('../models');
const usageService = require('../services/usage.service');

// Quota concurrency is tested without progressive cooldown; throttle
// concurrency has its own suite in throttle.test.js.
beforeEach(async () => {
  await resetDatabase();
  await disableThrottling();
});

describe('atomic quota consumption under concurrency (real MariaDB)', () => {
  it('never lets parallel requests exceed the daily limit', async () => {
    const user = await createVerifiedUser();
    const userId = user.publicUser.id;
    const free = await Plan.findOne({ where: { code: 'FREE' } });

    // Keep the daily ceiling small so the race is easy to observe.
    await PlanLimit.update(
      { limitValue: 5 },
      { where: { planId: free.id, feature: 'ai_request', period: 'daily' } },
    );

    const now = new Date();
    const attempts = 16;
    const results = await Promise.allSettled(
      Array.from({ length: attempts }, (_, index) => usageService.consumeUsage({
        userId,
        feature: 'ai_request',
        quantity: 1,
        requestKey: `concurrent_${index}_${crypto.randomUUID()}`,
        now,
      })),
    );

    const fulfilled = results.filter((result) => result.status === 'fulfilled');
    const rejected = results.filter((result) => result.status === 'rejected');

    expect(fulfilled).toHaveLength(5);
    expect(rejected).toHaveLength(attempts - 5);
    for (const result of rejected) {
      expect(result.reason.code).toBe('USAGE_LIMIT_EXCEEDED');
    }

    const counter = await UsageCounter.findOne({
      where: { userId, feature: 'ai_request', period: 'daily' },
      order: [['periodStart', 'DESC']],
    });
    expect(Number(counter.used)).toBe(5);
    expect(await UsageLog.count({ where: { userId, status: 'consumed' } })).toBe(5);
  });

  it('serializes duplicate idempotency keys: one charge, both callers get a result', async () => {
    const user = await createVerifiedUser();
    const userId = user.publicUser.id;
    const key = `same_${crypto.randomUUID()}`;
    const now = new Date();

    const results = await Promise.allSettled([
      usageService.consumeUsage({ userId, feature: 'ai_request', quantity: 2, requestKey: key, now }),
      usageService.consumeUsage({ userId, feature: 'ai_request', quantity: 2, requestKey: key, now }),
    ]);

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(2);
    const statuses = results.map((result) => result.value.replayed).sort();
    expect(statuses).toEqual([false, true]);

    const counter = await UsageCounter.findOne({
      where: { userId, feature: 'ai_request', period: 'daily' },
      order: [['periodStart', 'DESC']],
    });
    expect(Number(counter.used)).toBe(2);
    expect(await UsageLog.count({ where: { userId, requestKey: key } })).toBe(1);
  });
});
