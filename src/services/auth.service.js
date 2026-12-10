const userModel = require('../models/user.model');
const emailTokenModel = require('../models/email-token.model');
const tokenService = require('./token.service');
const mailService = require('./mail.service');
const subscriptionService = require('./subscription.service');
const throttleService = require('./throttle.service');
const { config } = require('../config/env');
const { sequelize } = require('../config/database');
const { hashPassword, comparePassword, randomToken } = require('../utils/crypto');
const { badRequest, conflict, unauthorized, forbidden } = require('../utils/error');
const { sha256 } = require('../utils/crypto');

const VERIFY_TTL_HOURS = 24;
const RESET_TTL_HOURS = 1;

const issueVerifyToken = async (user) => {
  await emailTokenModel.invalidatePending({ userId: user.id, type: 'verify' });
  const token = randomToken();
  await emailTokenModel.create({ userId: user.id, type: 'verify', token: sha256(token), expiresAt: tokenService.makeEmailTokenExpiry(VERIFY_TTL_HOURS) });
  await mailService.sendVerificationEmail(user, token);
  return token;
};

const issueResetToken = async (user) => {
  await emailTokenModel.invalidatePending({ userId: user.id, type: 'reset' });
  const token = randomToken();
  await emailTokenModel.create({ userId: user.id, type: 'reset', token: sha256(token), expiresAt: tokenService.makeEmailTokenExpiry(RESET_TTL_HOURS) });
  await mailService.sendResetEmail(user, token);
  return token;
};

const registerUser = async ({ email, name, password }) => {
  const passwordHash = await hashPassword(password);

  // User + default Free subscription commit together: if plan provisioning
  // fails, no half-registered account is left behind. The unique email
  // constraint remains the final guard against concurrent signup retries.
  const user = await sequelize.transaction(async (transaction) => {
    const existing = await userModel.findByEmail(email, { transaction });
    if (existing) throw conflict('An account with this email already exists. Try logging in.');

    // Email signup starts 'pending' — 'markVerified' releases it to 'active'
    // once the email is verified. Google OAuth users start active.
    const created = await userModel.createUser({
      email,
      name,
      passwordHash,
      status: 'pending',
    }, { transaction });

    await subscriptionService.assignDefaultFreePlan(created.id, {
      transaction,
      source: 'signup',
    });

    return created;
  });

  // Email delivery is deliberately outside the transaction (external I/O
  // must not hold DB locks); plan provisioning is already committed.
  await issueVerifyToken(user);
  return userModel.publicUser(user);
};

const verifyEmailToken = async (rawToken) => {
  const record = await emailTokenModel.findValidByToken({ token: sha256(rawToken), type: 'verify' });
  if (!record) throw badRequest('This verification link is invalid, expired or already used.');
  // A verification URL is already an unguessable, one-time credential. Applying
  // a progressive cooldown here makes concurrent browser requests misleading:
  // one can verify the account while a duplicate receives a 429. Cooldowns stay
  // on requests that send/reset credentials (resend verification and password
  // recovery), while this endpoint remains protected by the route rate limiter.
  await emailTokenModel.markUsed(record.id);
  await userModel.markVerified(record.userId);
  return userModel.publicUser(await userModel.findById(record.userId));
};

/**
 * Full email-verification flow: consume the token, then log the user in —
 * only released ('active') accounts get a session; an admin-disabled
 * account gets its email verified but no cookies (stays logged out).
 * Returns { user, active } so the controller can phrase the message.
 */
const completeEmailVerification = async (rawToken, req, res) => {
  const user = await verifyEmailToken(rawToken);
  const fresh = await userModel.findById(user.id);
  const active = fresh.status === 'active';
  if (active) {
    // Backfills legacy accounts as well as confirming signup provisioning.
    await subscriptionService.ensureActiveSubscription(fresh.id);
    await tokenService.issueSession(req, res, fresh);
  }
  return { user, active };
};

const defaultAuthCooldownSeconds = () => (
  !config.isTest && config.authThrottle?.enabled ? config.authThrottle.baseDelaySeconds : 0
);

const resendVerification = async (email) => {
  const user = await userModel.findByEmail(email);
  // Generic response on purpose: never reveal whether the email exists.
  // Only the email-verified flag gates resending: 'pending' accounts (and any
  // legacy unverified ones) are allowed to (re)request the link.
  if (user && !user.emailVerified) {
    const result = await throttleService.enforceAuthThrottle({ userId: user.id, feature: 'verify_email' });
    await issueVerifyToken(user);
    return { retryAfterSeconds: result?.cooldownSeconds ?? 0 };
  }
  return { retryAfterSeconds: defaultAuthCooldownSeconds() };
};

const loginUser = async ({ email, password }) => {
  const user = await userModel.findByEmail(email);
  const passwordOk = user && user.passwordHash && (await comparePassword(password, user.passwordHash));
  if (!passwordOk) throw unauthorized('Invalid email or password');

  // 'pending' and legacy unverified accounts get the verify hint; a verified,
  // admin-disabled account gets the disable message.
  if (!user.emailVerified || user.status === 'pending') throw forbidden('EMAIL_NOT_VERIFIED', 'Please verify your email before logging in. Check your inbox for the verification link.');
  if (user.status === 'disabled') throw forbidden('ACCOUNT_DISABLED', 'This account has been disabled.');

  // Legacy accounts that predate plans get a Free subscription on first login.
  await subscriptionService.ensureActiveSubscription(user.id);

  return userModel.publicUser(user);
};

const requestPasswordReset = async (email) => {
  const user = await userModel.findByEmail(email);
  // Generic response on purpose: never reveal whether the email exists.
  // status==='active' excludes both 'pending' and 'disabled' accounts — reset
  // assumes a verified account; unverified users must verify their email first.
  if (user && user.status === 'active') {
    const result = await throttleService.enforceAuthThrottle({ userId: user.id, feature: 'forgot_password' });
    await issueResetToken(user);
    return { retryAfterSeconds: result?.cooldownSeconds ?? 0 };
  }
  return { retryAfterSeconds: defaultAuthCooldownSeconds() };
};

const resetPassword = async ({ token, password }) => {
  const record = await emailTokenModel.findValidByToken({ token: sha256(token), type: 'reset' });
  if (!record) throw badRequest('This reset link is invalid, expired or already used.');

  await throttleService.enforceAuthThrottle({ userId: record.userId, feature: 'reset_password' });
  await emailTokenModel.markUsed(record.id);
  await userModel.updatePassword(record.userId, password); // model hashes internally
  await tokenService.revokeAllForUser(record.userId); // log out all sessions
  return userModel.publicUser(await userModel.findById(record.userId));
};

module.exports = {
  registerUser,
  verifyEmailToken,
  completeEmailVerification,
  resendVerification,
  loginUser,
  requestPasswordReset,
  resetPassword,
};
