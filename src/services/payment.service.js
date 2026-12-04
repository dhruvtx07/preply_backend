const crypto = require('crypto');
const { sequelize } = require('../config/database');
const { config } = require('../config/env');
const { PaymentOrder, PaymentEvent } = require('../models');
const planService = require('./plan.service');
const subscriptionService = require('./subscription.service');
const {
  ApiError,
  badRequest,
  conflict,
  notFound,
  unauthorized,
  serviceUnavailable,
} = require('../utils/error');

const CHECKOUT_KEY_PATTERN = /^[A-Za-z0-9:_-]{8,128}$/;
const dbErrorCode = (error) => error?.original?.code || error?.parent?.code || error?.code;
const isDuplicate = (error) => error?.name === 'SequelizeUniqueConstraintError' || dbErrorCode(error) === 'ER_DUP_ENTRY';

const normalizeCheckoutKey = (key) => {
  if (key === undefined || key === null || key === '') return null;
  const normalized = String(key).trim();
  if (!CHECKOUT_KEY_PATTERN.test(normalized)) {
    throw badRequest('A valid idempotency key is required.', { field: 'Idempotency-Key' });
  }
  return normalized;
};

const serializeOrder = (order) => ({
  id: Number(order.id),
  planCode: order.planCode,
  amount: Number(order.amount),
  currency: order.currency,
  status: order.status,
  provider: order.provider,
  providerOrderId: order.providerOrderId,
  createdAt: order.createdAt,
  paidAt: order.paidAt,
});

const createCheckout = async ({ userId, planCode, checkoutKey }) => {
  const normalizedKey = normalizeCheckoutKey(checkoutKey);
  const plan = await planService.getActivePlanByCode(planCode);

  if (!plan) throw notFound(`Plan "${planCode}" not found`);
  if (Number(plan.price) <= 0) throw badRequest('The Free plan does not require checkout.');
  if (!subscriptionService.PAID_INTERVALS.includes(plan.billingInterval)) {
    throw badRequest('This plan cannot be purchased.');
  }

  if (normalizedKey) {
    const existing = await PaymentOrder.findOne({ where: { userId, checkoutKey: normalizedKey } });
    if (existing) {
      if (existing.planCode !== plan.code) {
        throw conflict('This idempotency key was already used for a different plan.');
      }
      return { order: serializeOrder(existing), replayed: true };
    }
  }

  const order = await PaymentOrder.create({
    userId,
    planId: plan.id,
    planCode: plan.code,
    // Always server-side plan price — never client supplied.
    amount: plan.price,
    currency: plan.currency,
    status: 'pending',
    provider: config.payments.provider,
    checkoutKey: normalizedKey,
  });

  return { order: serializeOrder(order), replayed: false };
};

const verifySignature = (rawBody, signature) => {
  if (!config.payments.webhookSecret) {
    throw serviceUnavailable('PAYMENTS_NOT_CONFIGURED', 'Payment webhook verification is not configured.');
  }
  if (!signature) throw unauthorized('Missing payment webhook signature');

  const expected = crypto
    .createHmac('sha256', config.payments.webhookSecret)
    .update(rawBody || Buffer.from(''))
    .digest('hex');
  const provided = String(signature).replace(/^sha256=/i, '').trim();
  const expectedBuffer = Buffer.from(expected, 'hex');
  const providedBuffer = Buffer.from(provided, 'hex');

  if (expectedBuffer.length !== providedBuffer.length || !crypto.timingSafeEqual(expectedBuffer, providedBuffer)) {
    throw new ApiError(401, 'INVALID_SIGNATURE', 'Invalid payment webhook signature');
  }
};

const findOrder = async (payload, transaction) => {
  if (payload.orderId) {
    const order = await PaymentOrder.findByPk(payload.orderId, { transaction, lock: transaction.LOCK.UPDATE });
    if (order) return order;
  }
  if (payload.providerOrderId) {
    return PaymentOrder.findOne({
      where: { providerOrderId: payload.providerOrderId },
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
  }
  return null;
};

/**
 * Trusted webhook entry point. The signature covers the raw request body.
 * A provider event can only activate a paid plan after this verification;
 * frontend-reported payment status is never accepted.
 */
const processWebhook = async ({ rawBody, signature, payload }) => {
  verifySignature(rawBody, signature);

  try {
    return await sequelize.transaction(async (transaction) => {
      const duplicate = await PaymentEvent.findOne({
        where: { providerEventId: payload.eventId },
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      if (duplicate) return { duplicate: true, orderId: Number(duplicate.paymentOrderId) };

      const order = await findOrder(payload, transaction);
      if (!order) throw notFound('Payment order not found');

      const eventPayload = {
        status: payload.status,
        type: payload.type || `payment.${payload.status}`,
        providerTransactionId: payload.providerTransactionId || null,
      };

      if (payload.status === 'failed') {
        if (order.status === 'pending') {
          await order.update({ status: 'failed' }, { transaction });
        }
        await PaymentEvent.create({
          paymentOrderId: order.id,
          providerEventId: payload.eventId,
          eventType: eventPayload.type,
          payload: eventPayload,
          processedAt: new Date(),
        }, { transaction });

        return { duplicate: false, order: serializeOrder(order), activated: false };
      }

      if (payload.status !== 'succeeded') {
        throw badRequest(`Unsupported payment status: ${payload.status}`);
      }

      if (payload.amount !== undefined && Number(payload.amount) !== Number(order.amount)) {
        throw badRequest('Payment amount does not match the order amount.');
      }
      if (payload.currency && String(payload.currency).toUpperCase() !== order.currency) {
        throw badRequest('Payment currency does not match the order currency.');
      }

      if (order.status === 'paid') {
        // A new event for an already-paid order must not activate again.
        await PaymentEvent.create({
          paymentOrderId: order.id,
          providerEventId: payload.eventId,
          eventType: eventPayload.type,
          payload: eventPayload,
          processedAt: new Date(),
        }, { transaction });
        return { duplicate: true, order: serializeOrder(order), activated: false };
      }

      if (order.status !== 'pending') {
        throw conflict(`Payment order is ${order.status} and cannot be activated.`);
      }

      const activation = await subscriptionService.activatePaidPlan({
        userId: order.userId,
        planCode: order.planCode,
        paymentOrderId: order.id,
        startsAt: new Date(),
        source: 'payment',
        transaction,
      });

      await order.update({
        status: 'paid',
        paidAt: new Date(),
        providerPaymentId: payload.providerTransactionId || null,
        providerOrderId: payload.providerOrderId || order.providerOrderId,
      }, { transaction });

      await PaymentEvent.create({
        paymentOrderId: order.id,
        providerEventId: payload.eventId,
        eventType: eventPayload.type,
        payload: eventPayload,
        processedAt: new Date(),
      }, { transaction });

      return {
        duplicate: false,
        order: serializeOrder(order),
        activated: true,
        subscription: subscriptionService.serializeSubscription(activation.subscription, activation.plan),
      };
    });
  } catch (error) {
    // Concurrent duplicate webhooks can both pass the initial lookup; the
    // unique provider_event_id is the final guard.
    if (isDuplicate(error)) {
      const existing = await PaymentEvent.findOne({ where: { providerEventId: payload.eventId } });
      if (existing) return { duplicate: true, orderId: Number(existing.paymentOrderId) };
    }
    throw error;
  }
};

module.exports = {
  createCheckout,
  processWebhook,
  verifySignature,
  serializeOrder,
};
