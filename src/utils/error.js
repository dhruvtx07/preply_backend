class ApiError extends Error {
  constructor(status, code, message, details = null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const badRequest = (message, details) => new ApiError(400, 'BAD_REQUEST', message, details);
const unauthorized = (message = 'Unauthorized') => new ApiError(401, 'UNAUTHORIZED', message);
const forbidden = (code, message) => new ApiError(403, code, message);
const notFound = (message = 'Resource not found') => new ApiError(404, 'NOT_FOUND', message);
const conflict = (message) => new ApiError(409, 'CONFLICT', message);
const tooManyRequests = (message = 'Too many requests, try again later') =>
  new ApiError(429, 'TOO_MANY_REQUESTS', message);

// Product quota exhaustion is distinct from infrastructure rate limiting.
const usageLimitExceeded = (message, details) =>
  new ApiError(429, 'USAGE_LIMIT_EXCEEDED', message, details);

// Progressive product cooldown is distinct from both quota exhaustion and
// infrastructure rate limiting. Details carry nextAllowedAt / retryAfterSeconds.
const progressiveThrottleActive = (message, details) =>
  new ApiError(429, 'PROGRESSIVE_THROTTLE_ACTIVE', message, details);

const featureNotAvailable = (feature) =>
  new ApiError(400, 'FEATURE_NOT_AVAILABLE', `Feature "${feature}" is not available on your current plan.`);

const paymentRequired = (message = 'A verified payment is required to activate this plan.') =>
  new ApiError(402, 'PAYMENT_REQUIRED', message);

const serviceUnavailable = (code, message) =>
  new ApiError(503, code, message);

module.exports = {
  ApiError,
  badRequest,
  unauthorized,
  forbidden,
  notFound,
  conflict,
  tooManyRequests,
  usageLimitExceeded,
  progressiveThrottleActive,
  featureNotAvailable,
  paymentRequired,
  serviceUnavailable,
};
