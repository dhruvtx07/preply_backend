const { ApiError } = require('./error');
const { fail } = require('./response');
const { config } = require('../config/env');
const { logger } = require('./logger');
const { write: writeErrorLog } = require('../models/error-log.model');
const { sendErrorEmail } = require('../services/mail.service');

const isApiError = (error) => error instanceof ApiError;
const isDupEntry = (error) => error.code === 'ER_DUP_ENTRY';

const fromDuplicateEntry = (error) => {
  const field = (error.message.match(/for key '[\w.]*?(\w+)'/) || [])[1];
  return new ApiError(409, 'DUPLICATE_VALUE', `${field || 'Value'} already exists`, { field });
};

const fromZodError = (error) => new ApiError(
  422,
  'VALIDATION_ERROR',
  'Validation failed',
  error.issues.map((issue) => ({ field: issue.path.join('.'), message: issue.message })),
);

// body-parser failures (malformed JSON, oversized payload, bad charset) are
// client errors — don't let them surface as 500s with a stack dump.
const BODY_PARSER_ERRORS = {
  'entity.parse.failed': [400, 'INVALID_JSON', 'Request body is not valid JSON'],
  'entity.too.large': [413, 'PAYLOAD_TOO_LARGE', 'Request body exceeds the size limit'],
  'charset.unsupported': [415, 'UNSUPPORTED_CHARSET', 'Unsupported request body encoding'],
};

const fromBodyParser = (error) => {
  const entry = BODY_PARSER_ERRORS[error.type];
  return entry ? new ApiError(...entry) : null;
};

// Multer upload failures (multipart parsing, oversized/extra files) are client
// errors — same principle as the body-parser mapping above.
const fromMulter = (error) => {
  if (error.code === 'LIMIT_FILE_SIZE') {
    return new ApiError(413, 'PAYLOAD_TOO_LARGE', 'Uploaded file is too large (max 5MB)');
  }
  return new ApiError(400, 'INVALID_FILE', `File upload failed: ${error.code || 'unknown error'}`);
};

const logError = (apiError, original = apiError) => {
  // Controlled 4xx ApiErrors are normal traffic (validation, auth guards, 401
  // session checks from the frontend bootstrap): one tidy line, no stack spam.
  if (isApiError(apiError) && apiError.status < 500) {
    logger.warn(`⚠️ ${apiError.status} ${apiError.code}: ${apiError.message}`);
    return;
  }
  // 5xx: keep the original error's stack — the normalised wrapper loses it.
  if (config.isProd) {
    logger.error(`Unhandled error: ${original.stack || original.message}`);
    return;
  }
  logger.error(`💥 ${original.stack || original.message}`);
};

const errorHandler = (error, req, res, next) => {
  // Normalise every failure to an ApiError so the log and the response match.
  let apiError = error;
  if (error.name === 'ZodError') apiError = fromZodError(error);
  else if (isDupEntry(error)) apiError = fromDuplicateEntry(error);
  else if (error.name === 'MulterError') apiError = fromMulter(error);
  else if (error.type && !isApiError(error)) apiError = fromBodyParser(error) ?? apiError;
  else if (!isApiError(error)) apiError = new ApiError(500, 'INTERNAL_ERROR', config.isProd ? 'Something went wrong' : error.message);

  logError(apiError, error);

  // 5xx → ops alert email (fire-and-forget, ERROR_EMAIL_TO recipients).
  // Controlled 4xx traffic is normal, so it never pages anyone.
  if (apiError.status >= 500) {
    sendErrorEmail({
      subject: `${apiError.status} ${apiError.code} — ${req?.method ?? '?'} ${req?.originalUrl ?? '?'}`,
      body: [
        `Status:  ${apiError.status} ${apiError.code}`,
        `Time:    ${new Date().toISOString()}`,
        `Env:     ${config.env}`,
        `Method:  ${req?.method ?? 'n/a'}`,
        `Path:    ${req?.originalUrl ?? 'n/a'}`,
        `User ID: ${req?.user?.sub ?? req?.profile?.id ?? 'n/a'}`,
        `IP:      ${req?.ip ?? 'n/a'}`,
        `Req ID:  ${req?.id ?? 'n/a'}`,
        '',
        `Message: ${apiError.message ?? 'n/a'}`,
        `Details: ${apiError.details ? JSON.stringify(apiError.details) : 'n/a'}`,
        '',
        'Stack:',
        (error?.stack ?? 'n/a').split('\n').slice(0, 12).join('\n'),
      ].join('\n'),
    });
  }

  // Fire-and-forget DB persistence — never blocks or breaks the response.
  writeErrorLog({
    userId: Number(req?.user?.sub ?? req?.profile?.id) || null,
    status: apiError.status,
    code: apiError.code,
    message: apiError.message,
    details: apiError.details ?? null,
    stack: error.stack ?? null,
    method: req?.method ?? null,
    path: req?.originalUrl ?? null,
    requestId: req?.id ?? null,
  }).catch((err) => logger.warn(`⚠️ error_logs write failed: ${err.message}`));

  // Progressive cooldowns advertise the wait with the standard header as well
  // as the response details, so generic HTTP clients can back off correctly.
  if (apiError.code === 'PROGRESSIVE_THROTTLE_ACTIVE' && apiError.details?.retryAfterSeconds) {
    res.set('Retry-After', String(apiError.details.retryAfterSeconds));
  }

  return fail(req, res, {
    status: apiError.status,
    message: apiError.message,
    code: apiError.code,
    details: apiError.details,
  });
};

const notFoundHandler = (req, res, next) =>
  next(new ApiError(404, 'ROUTE_NOT_FOUND', `Route ${req.method} ${req.originalUrl} not found`));

module.exports = { errorHandler, notFoundHandler };
