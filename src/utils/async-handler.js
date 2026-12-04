/**
 * Wraps an async route handler so controllers stay thin: they just call a
 * service and return a response, and any error a service throws (or a
 * promise that rejects) is forwarded to the central errorHandler.
 * No try/catch needed inside controllers — this IS the catch.
 */
const asyncHandler = (handler) => (req, res, next) =>
  Promise.resolve(handler(req, res, next)).catch(next);

module.exports = { asyncHandler };
