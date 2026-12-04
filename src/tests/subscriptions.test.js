const crypto = require('crypto');
const { resetDatabase, disableThrottling } = require('./helpers/db');
const { post, postWithHeaders, get, assertSuccess, assertError } = require('./helpers/api');
const { VALID_USER, createVerifiedUser, login } = require('./helpers/fixtures');
const { config } = require('../config/env');
const {
  UserSubscription,
  Plan,
  PlanLimit,
  PaymentOrder,
} = require('../models');
const subscriptionService = require('../services/subscription.service');
const usageService = require('../services/usage.service');

// Subscription tests focus on plan/usage transitions, not cooldowns.
beforeEach(async () => {
  await resetDatabase();
  await disableThrottling();
});

const activeSubscriptionCount = (userId, planCode) => UserSubscription.count({
  where: { userId, status: 'active', ...(planCode ? { planCode } : {}) },
});

const signWebhook = (payload) => crypto
  .createHmac('sha256', config.payments.webhookSecret)
  .update(JSON.stringify(payload))
  .digest('hex');

describe('signup + subscription provisioning', () => {
  it('assigns exactly one FREE subscription during registration', async () => {
    const res = await post('/auth/register', VALID_USER);
    const body = assertSuccess(res, 201);
    const userId = body.data.user.id;

    const subscriptions = await UserSubscription.findAll({ where: { userId } });
    expect(subscriptions).toHaveLength(1);
    expect(subscriptions[0].planCode).toBe('FREE');
    expect(subscriptions[0].status).toBe('active');
    expect(await activeSubscriptionCount(userId, 'FREE')).toBe(1);
  });

  it('signup retry does not duplicate the Free subscription', async () => {
    const first = await post('/auth/register', VALID_USER);
    const userId = assertSuccess(first, 201).data.user.id;

    const retry = await post('/auth/register', VALID_USER);
    assertError(retry, 409, 'CONFLICT');

    expect(await UserSubscription.count({ where: { userId } })).toBe(1);
  });

  it('legacy login backfills a missing Free subscription', async () => {
    const user = await createVerifiedUser();
    await UserSubscription.destroy({ where: { userId: user.publicUser.id } });
    expect(await UserSubscription.count({ where: { userId: user.publicUser.id } })).toBe(0);

    await login(user);

    expect(await activeSubscriptionCount(user.publicUser.id, 'FREE')).toBe(1);
  });

  it('an expired paid subscription falls back to Free without losing history', async () => {
    const user = await createVerifiedUser();
    const userId = user.publicUser.id;
    const pro = await Plan.findOne({ where: { code: 'PRO' } });
    const past = new Date(Date.now() - 24 * 60 * 60 * 1000);

    await UserSubscription.update({ status: 'expired' }, { where: { userId, status: 'active' } });
    const expired = await UserSubscription.create({
      userId,
      planId: pro.id,
      planCode: 'PRO',
      status: 'active',
      startsAt: new Date(past.getTime() - 30 * 24 * 60 * 60 * 1000),
      endsAt: past,
      source: 'payment',
    });

    const current = await subscriptionService.getCurrentSubscription(userId, { now: new Date() });

    expect(current.plan.code).toBe('FREE');
    expect(current.subscription.planCode).toBe('FREE');
    expect((await UserSubscription.findByPk(expired.id)).status).toBe('expired');
    expect(await activeSubscriptionCount(userId, 'FREE')).toBe(1);
    expect(await UserSubscription.count({ where: { userId, planCode: 'PRO' } })).toBe(1);
  });
});

describe('checkout + verified payment webhook', () => {
  it('creates a pending order with the server-side plan price (client amount ignored)', async () => {
    const user = await createVerifiedUser();
    const { accessCookie } = await login(user);

    const res = await post('/subscriptions/checkout', {
      planCode: 'PRO',
      amount: 1,
      price: 1,
      status: 'paid',
    }, accessCookie);
    const body = assertSuccess(res, 201);

    expect(body.data.order.status).toBe('pending');
    expect(body.data.order.amount).toBe(499);
    expect(body.data.order.planCode).toBe('PRO');

    const order = await PaymentOrder.findByPk(body.data.order.id);
    expect(Number(order.amount)).toBe(499);
  });

  it('rejects an unverified payment signature and activates nothing', async () => {
    const user = await createVerifiedUser();
    const { accessCookie } = await login(user);
    const checkout = await post('/subscriptions/checkout', { planCode: 'PRO' }, accessCookie);
    const orderId = assertSuccess(checkout, 201).data.order.id;

    const payload = {
      eventId: `evt_${crypto.randomUUID()}`,
      orderId,
      status: 'succeeded',
      providerTransactionId: 'pay_unverified',
    };
    const res = await postWithHeaders('/payments/webhook', payload, {
      'X-Payment-Signature': 'deadbeef',
    });

    assertError(res, 401, 'INVALID_SIGNATURE');
    expect((await PaymentOrder.findByPk(orderId)).status).toBe('pending');
    expect(await activeSubscriptionCount(user.publicUser.id, 'PRO')).toBe(0);

    // A correctly signed event with a tampered amount is still rejected.
    const tampered = { ...payload, eventId: `evt_${crypto.randomUUID()}`, amount: 1 };
    const mismatch = await postWithHeaders('/payments/webhook', tampered, {
      'X-Payment-Signature': signWebhook(tampered),
    });
    assertError(mismatch, 400, 'BAD_REQUEST');
    expect(await activeSubscriptionCount(user.publicUser.id, 'PRO')).toBe(0);
  });

  it('activates PRO only after a verified webhook, and replays safely', async () => {
    const user = await createVerifiedUser();
    const { accessCookie } = await login(user);
    const checkout = await post('/subscriptions/checkout', { planCode: 'PRO' }, accessCookie);
    const orderId = assertSuccess(checkout, 201).data.order.id;

    const payload = {
      eventId: `evt_${crypto.randomUUID()}`,
      orderId,
      status: 'succeeded',
      type: 'payment.succeeded',
      providerTransactionId: 'pay_verified_1',
    };
    const signature = signWebhook(payload);

    const first = await postWithHeaders('/payments/webhook', payload, {
      'X-Payment-Signature': `sha256=${signature}`,
    });
    const firstBody = assertSuccess(first, 200);
    expect(firstBody.data.activated).toBe(true);
    expect(firstBody.data.subscription.planCode).toBe('PRO');

    const current = await get('/subscriptions/current', accessCookie);
    const currentBody = assertSuccess(current, 200);
    expect(currentBody.data.plan.code).toBe('PRO');
    expect(currentBody.data.subscription.status).toBe('active');
    expect(currentBody.data.subscription.endsAt).toBeTruthy();
    expect(currentBody.data.entitlements.ai_request.daily).toBe(100);

    // Same event replayed (even with a leading sha256= prefix).
    const replay = await postWithHeaders('/payments/webhook', payload, {
      'X-Payment-Signature': signature,
    });
    const replayBody = assertSuccess(replay, 200);
    expect(replayBody.data.duplicate).toBe(true);
    expect(await activeSubscriptionCount(user.publicUser.id, 'PRO')).toBe(1);

    const order = await PaymentOrder.findByPk(orderId);
    expect(order.status).toBe('paid');
    expect(order.paidAt).toBeTruthy();
  });

  it('cancels at period end and refuses to cancel Free', async () => {
    const user = await createVerifiedUser();
    const { accessCookie } = await login(user);

    const freeCancel = await post('/subscriptions/cancel', {}, accessCookie);
    assertError(freeCancel, 400, 'BAD_REQUEST');

    await subscriptionService.activatePaidPlan({ userId: user.publicUser.id, planCode: 'PRO' });
    const cancel = await post('/subscriptions/cancel', {}, accessCookie);
    const body = assertSuccess(cancel, 200);
    expect(body.data.subscription.cancelAtPeriodEnd).toBe(true);
    expect(body.data.subscription.status).toBe('active');

    // Idempotent second cancel.
    const again = await post('/subscriptions/cancel', {}, accessCookie);
    assertSuccess(again, 200);
  });
});

describe('upgrade / downgrade entitlement rules', () => {
  it('preserves usage on upgrade and applies a lower snapshot on downgrade', async () => {
    const user = await createVerifiedUser();
    const userId = user.publicUser.id;
    const { accessCookie } = await login(user);

    const consumed = await postWithHeaders('/usage/consume', { feature: 'ai_request', quantity: 3 }, {
      Cookie: accessCookie,
      'Idempotency-Key': `consume_${crypto.randomUUID()}`,
    });
    assertSuccess(consumed, 200);

    await subscriptionService.activatePaidPlan({ userId, planCode: 'PRO' });
    let usage = await usageService.getFeatureUsage(userId, 'ai_request');
    expect(usage.plan.code).toBe('PRO');
    expect(usage.periods.daily.used).toBe(3);

    // Paid entitlements are snapshotted: editing PRO does not affect this user.
    const pro = await Plan.findOne({ where: { code: 'PRO' } });
    await PlanLimit.update({ limitValue: 1 }, { where: { planId: pro.id, feature: 'ai_request', period: 'daily' } });
    usage = await usageService.getFeatureUsage(userId, 'ai_request');
    expect(usage.periods.daily.limit).toBe(100);

    // A lower paid plan (configurable, seeded by an admin) can be activated.
    const basic = await Plan.create({
      code: 'BASIC',
      name: 'Basic',
      price: 99,
      currency: 'INR',
      billingInterval: 'month',
      status: 'active',
      isDefault: false,
      sortOrder: 4,
    });
    await PlanLimit.bulkCreate([
      { planId: basic.id, feature: 'ai_request', period: 'daily', limitValue: 2 },
      { planId: basic.id, feature: 'ai_request', period: 'monthly', limitValue: 20 },
    ]);

    await subscriptionService.activatePaidPlan({ userId, planCode: 'BASIC', source: 'admin' });
    usage = await usageService.getFeatureUsage(userId, 'ai_request');
    expect(usage.plan.code).toBe('BASIC');
    expect(usage.periods.daily.used).toBe(3);
    expect(usage.periods.daily.limit).toBe(2);
    expect(usage.periods.daily.remaining).toBe(0);

    await expect(usageService.consumeUsage({
      userId,
      feature: 'ai_request',
      quantity: 1,
      requestKey: `downgrade_${crypto.randomUUID()}`,
    })).rejects.toMatchObject({ code: 'USAGE_LIMIT_EXCEEDED', status: 429 });

    // Existing usage was not reset to make the downgrade look valid.
    usage = await usageService.getFeatureUsage(userId, 'ai_request');
    expect(usage.periods.daily.used).toBe(3);
  });

  it('Free plan limit edits apply live to free users', async () => {
    const user = await createVerifiedUser();
    const free = await Plan.findOne({ where: { code: 'FREE' } });
    await PlanLimit.update({ limitValue: 7 }, { where: { planId: free.id, feature: 'ai_request', period: 'daily' } });

    const usage = await usageService.getFeatureUsage(user.publicUser.id, 'ai_request');
    expect(usage.periods.daily.limit).toBe(7);
  });
});
