const oauthService = require('../services/oauth.service');
const { config } = require('../config/env');
const { logger } = require('../utils/logger');
const { asyncHandler } = require('../utils/async-handler');

const COOKIE_OPTIONS = (maxAgeMs, path = '/api/v1/auth') => ({
  httpOnly: true,
  secure: config.isProd,
  sameSite: 'lax',
  path,
  maxAge: maxAgeMs,
});

// OAuth state cookie must be readable by /api/v1/oauth/* routes → path must be /api/v1/oauth
const STATE_COOKIE_OPTIONS = (maxAgeMs) => COOKIE_OPTIONS(maxAgeMs, '/api/v1/oauth');

const buildErrorUrl = (message) => `${config.frontendUrl}/oauth/callback?status=error&message=${encodeURIComponent(message)}`;
const successUrl = () => `${config.frontendUrl}/oauth/callback?status=success`;

/** GET /oauth/google — kick off the flow: state cookie + redirect to consent. */
const startGoogle = asyncHandler((req, res) => {
  const { state, url } = oauthService.buildAuthUrl();
  res.cookie(oauthService.STATE_COOKIE, state, STATE_COOKIE_OPTIONS(oauthService.STATE_MAX_AGE_MS));
  return res.redirect(url);
});

/**
 * GET /oauth/google/callback — the service does the whole flow and throws;
 * the controller only translates the outcome into redirects. The catch
 * stays here on purpose: OAuth failures must redirect the browser to the
 * frontend error page, not return a JSON error envelope.
 */
const handleGoogleCallback = asyncHandler(async (req, res) => {
  try {
    await oauthService.completeGoogleLogin({
      code: req.query.code,
      state: req.query.state,
      storedState: req.cookies?.[oauthService.STATE_COOKIE],
      req,
      res,
    });

    res.cookie(oauthService.STATE_COOKIE, '', STATE_COOKIE_OPTIONS(1));
    return res.redirect(successUrl());
  } catch (error) {
    logger.error(`Google OAuth failed: ${error.stack || error.message}`);
    return res.redirect(buildErrorUrl('Google sign-in failed. Please try again.'));
  }
});

module.exports = { startGoogle, handleGoogleCallback };
