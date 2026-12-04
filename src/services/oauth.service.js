const { config } = require('../config/env');
const { randomToken } = require('../utils/crypto');
const { forbidden } = require('../utils/error');
const userModel = require('../models/user.model');
const oauthAccountModel = require('../models/oauth-account.model');
const tokenService = require('./token.service');
const subscriptionService = require('./subscription.service');
const { sequelize } = require('../config/database');

const PROVIDER = 'google';
const SCOPE = 'openid email profile';
const STATE_COOKIE = 'oauth_state';
const STATE_MAX_AGE_MS = 10 * 60 * 1000;

const buildAuthUrl = () => {
  const state = randomToken();
  const params = new URLSearchParams({
    client_id: config.google.clientId,
    redirect_uri: config.google.redirectUri,
    response_type: 'code',
    scope: SCOPE,
    state,
    prompt: 'select_account',
  });
  return { state, url: `https://accounts.google.com/o/oauth2/v2/auth?${params}` };
};

const exchangeCodeForTokens = async (code) => {
  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: config.google.clientId,
      client_secret: config.google.clientSecret,
      redirect_uri: config.google.redirectUri,
      grant_type: 'authorization_code',
    }),
  });
  if (!response.ok) throw new Error(`Google token exchange failed: ${await response.text()}`);
  return response.json();
};

const fetchProfile = async (accessToken) => {
  const response = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!response.ok) throw new Error(`Google profile fetch failed: ${await response.text()}`);
  return response.json();
};

const buildGoogleProfile = (payload) => ({
  providerUserId: String(payload.sub),
  email: String(payload.email || '').toLowerCase(),
  name: payload.name || (payload.email ? payload.email.split('@')[0] : 'Google User'),
  avatarUrl: payload.picture || null,
  emailVerifiedByGoogle: Boolean(payload.email_verified),
});

const createGoogleUser = async (profile) => {
  // User, OAuth link and default Free subscription are one unit of work.
  const user = await sequelize.transaction(async (transaction) => {
    const created = await userModel.createUser({
      email: profile.email,
      name: profile.name,
      avatarUrl: profile.avatarUrl,
      authProvider: PROVIDER,
      // Google has verified the email (userinfo email_verified) — born usable,
      // while email/username signups stay 'pending' via the model default.
      status: 'active',
    }, { transaction });

    await oauthAccountModel.create(
      { userId: created.id, provider: PROVIDER, providerUserId: profile.providerUserId },
      { transaction },
    );
    await subscriptionService.assignDefaultFreePlan(created.id, { transaction, source: 'signup' });

    return created;
  });

  return user;
};

const linkGoogleToUser = async (user, profile) => {
  await oauthAccountModel.create({ userId: user.id, provider: PROVIDER, providerUserId: profile.providerUserId });
  if (!user.emailVerified) await userModel.markVerified(user.id);
  if (!user.avatarUrl || !user.name) await userModel.updateProfile(user.id, profile);
  // Linking a legacy account also provisions its Free plan if it has none.
  await subscriptionService.ensureActiveSubscription(user.id);
  return userModel.findById(user.id);
};

const findOrCreateGoogleUser = async (profile) => {
  const linked = await oauthAccountModel.findByProviderUser(PROVIDER, profile.providerUserId);
  if (linked) return userModel.findById(linked.userId);

  const existing = await userModel.findByEmail(profile.email);
  return existing ? linkGoogleToUser(existing, profile) : createGoogleUser(profile);
};

const loginWithGoogle = async (code) => {
  const tokens = await exchangeCodeForTokens(code);
  const payload = await fetchProfile(tokens.access_token);
  const profile = buildGoogleProfile(payload);

  if (!profile.email) throw forbidden('OAUTH_NO_EMAIL', 'Google account did not return an email address');
  const user = await findOrCreateGoogleUser(profile);
  return userModel.publicUser(user);
};

/**
 * Full OAuth callback flow: validate the anti-CSRF state, exchange the code,
 * find/create the user, issue the session cookies. Throws on any failure —
 * the controller translates that into a redirect to the frontend error page.
 */
const completeGoogleLogin = async ({ code, state, storedState, req, res }) => {
  if (storedState !== state) {
    throw forbidden('OAUTH_STATE_MISMATCH', 'Sign-in session expired. Please try again.');
  }

  const profile = await loginWithGoogle(code);
  const user = await userModel.findById(profile.id);
  await tokenService.issueSession(req, res, user);
  return user;
};

module.exports = { buildAuthUrl, loginWithGoogle, completeGoogleLogin, STATE_COOKIE, STATE_MAX_AGE_MS };
