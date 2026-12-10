const rateLimit = require('express-rate-limit');
const { config } = require('../config/env');
const { fail } = require('../utils/response');

const noopLimiter = (req, res, next) => next();

const WINDOW_MS = 15 * 60 * 1000;

/** "42 seconds" / "3 minutes 5 seconds" — human text for the 429 message. */
const formatDuration = (ms) => {
  const totalSeconds = Math.max(1, Math.ceil(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds} second${totalSeconds === 1 ? '' : 's'}`;

  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  const parts = [`${minutes} minute${minutes === 1 ? '' : 's'}`];
  if (seconds > 0) parts.push(`${seconds} second${seconds === 1 ? '' : 's'}`);
  return parts.join(' ');
};

/**
 * Custom 429 handler: the default one sends a static string, so the client
 * never learns when the window actually resets. We read the store's
 * `resetTime`, send the standard `Retry-After` header, and phrase the
 * message with the real remaining time — recomputed on every hit.
 */
const buildHandler = (windowMs, message) => (req, res, next, options) => {
  const resetTime = req.rateLimit?.resetTime;
  const retryAfterMs = resetTime
    ? Math.max(0, new Date(resetTime).getTime() - Date.now())
    : windowMs;
  const retryAfterSeconds = Math.max(1, Math.ceil(retryAfterMs / 1000));

  res.set('Retry-After', String(retryAfterSeconds));

  return fail(req, res, {
    status: options.statusCode,
    code: 'TOO_MANY_REQUESTS',
    message: `${message} Try again in ${formatDuration(retryAfterMs)}.`,
    details: { retryAfterSeconds },
  });
};

const makeLimiter = ({ windowMs, limit, message }) => {
  if (config.isTest) return noopLimiter; // keep tests deterministic (no 429s)
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: 'draft-7', // RateLimit-Limit / Remaining / Reset
    legacyHeaders: false,
    handler: buildHandler(windowMs, message),
  });
};

const authLimiter = makeLimiter({ windowMs: WINDOW_MS, limit: 30, message: 'Too many requests.' });
const strictAuthLimiter = makeLimiter({ windowMs: WINDOW_MS, limit: 10, message: 'Too many attempts.' });
// Refresh is an automatic browser/SSE recovery path. It needs a separate,
// more generous bucket instead of sharing login and profile traffic.
const refreshLimiter = makeLimiter({ windowMs: WINDOW_MS, limit: 120, message: 'Too many session refresh attempts.' });
// Quota APIs are read/consume endpoints — keep them usable but bounded.
const usageLimiter = makeLimiter({ windowMs: 60 * 1000, limit: 120, message: 'Too many usage requests.' });

module.exports = { authLimiter, strictAuthLimiter, refreshLimiter, usageLimiter, formatDuration, buildHandler };
