const { z } = require('zod');
const { badRequest } = require('./error');

// Cheap, deterministic quality checks keep placeholder input from reaching
// Gemini. They intentionally do not try to judge a candidate's experience.
const meaningfulText = (value, { minCharacters = 1, minWords = 1 } = {}) => {
  const text = String(value || '').trim();
  const words = text.match(/[\p{L}\p{N}][\p{L}\p{N}+#./-]*/gu) || [];
  const characters = words.join('').replace(/[^\p{L}\p{N}]/gu, '').length;
  return characters >= minCharacters && words.length >= minWords;
};

const emailField = z.string().trim().toLowerCase().email('A valid email is required');
const passwordField = z.string().min(8, 'Password must be at least 8 characters').max(128);

const registerSchema = z.object({
  name: z.string().trim().min(2, 'Name must be at least 2 characters').max(100),
  email: emailField,
  password: passwordField,
});

const loginSchema = z.object({ email: emailField, password: z.string().min(1, 'Password is required') });

const tokenSchema = z.object({ token: z.string().min(32, 'A valid token is required') });

const resetSchema = tokenSchema.extend({ password: passwordField });

// ── Usage / plans / subscriptions ───────────────────────────
const featureField = z.string().trim().toLowerCase().regex(/^[a-z][a-z0-9_]{1,63}$/, 'A valid feature name is required');

const usageConsumeSchema = z.object({
  feature: featureField,
  quantity: z.coerce.number().int().min(1).max(1000).default(1),
  requestId: z.string().trim().regex(/^[A-Za-z0-9:_-]{8,128}$/, 'A valid idempotency key is required').optional(),
});

const featureParamSchema = z.object({ feature: featureField });

const usageHistorySchema = z.object({
  page: z.coerce.number().int().min(1).max(100000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  feature: featureField.optional(),
  status: z.enum(['consumed', 'reversed', 'reversal', 'failed']).optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
}).refine((value) => !value.from || !value.to || value.from <= value.to, {
  message: '"from" must be before or equal to "to"',
  path: ['from'],
});

const checkoutSchema = z.object({
  planCode: z.string().trim().min(2).max(50).regex(/^[A-Za-z0-9_]+$/, 'A valid plan code is required')
    .transform((value) => value.toUpperCase()),
  requestId: z.string().trim().regex(/^[A-Za-z0-9:_-]{8,128}$/, 'A valid idempotency key is required').optional(),
});

const paymentWebhookSchema = z.object({
  eventId: z.string().trim().min(8).max(191),
  orderId: z.union([z.number().int().positive(), z.string().trim().regex(/^\d+$/)]).optional(),
  providerOrderId: z.string().trim().min(1).max(191).optional(),
  status: z.enum(['succeeded', 'failed']),
  type: z.string().trim().max(100).optional(),
  providerTransactionId: z.string().trim().max(191).optional(),
  // Optional but recommended: provider-reported settled amount/currency.
  amount: z.coerce.number().positive().optional(),
  currency: z.string().trim().length(3).transform((value) => value.toUpperCase()).optional(),
}).refine((value) => value.orderId || value.providerOrderId, {
  message: 'orderId or providerOrderId is required',
  path: ['orderId'],
});

// ── Interview ───────────────────────────────────────────────
// POST /interview is multipart (multer) — text fields arrive as strings on
// req.body; the resume file itself is checked in the controller (req.file).
const interviewGenerateSchema = z.object({
  jobDescription: z.string().trim().min(1, 'A job description is required').max(20000)
    .refine((value) => meaningfulText(value, { minCharacters: 12, minWords: 2 }), {
      message: 'Please provide a meaningful job description (at least two words).',
    }),
  selfDescription: z.string().trim().max(10000).optional().default('')
    .refine((value) => !value || meaningfulText(value, { minCharacters: 12, minWords: 2 }), {
      message: 'Please provide a meaningful self description or leave it empty.',
    }),
  requestId: z.string().trim().regex(/^[A-Za-z0-9:_-]{8,128}$/, 'A valid idempotency key is required').optional(),
  async: z.union([z.boolean(), z.enum(['true', 'false', '1', '0'])]).optional(),
});

const interviewIdParamSchema = z.object({ interviewId: z.coerce.number().int().positive() });

const schemas = {
  register: registerSchema,
  login: loginSchema,
  email: z.object({ email: emailField }),
  token: tokenSchema,
  reset: resetSchema,
  usageConsume: usageConsumeSchema,
  usageHistory: usageHistorySchema,
  featureParam: featureParamSchema,
  checkout: checkoutSchema,
  paymentWebhook: paymentWebhookSchema,
  interviewGenerate: interviewGenerateSchema,
  interviewIdParam: interviewIdParamSchema,
};

const parse = (schema, value) => {
  const result = schema.safeParse(value);
  if (!result.success) {
    const details = result.error.issues.map((issue) => ({ field: issue.path.join('.'), message: issue.message }));
    return { error: badRequest('Validation failed', details) };
  }
  return { data: result.data };
};

const validate = (name) => (req, res, next) => {
  const { data, error } = parse(schemas[name], req.body);
  if (error) return next(error);
  req.body = data;
  return next();
};

/** Query validation: controllers read `req.validatedQuery` (Express 4 query is read-only). */
const validateQuery = (name) => (req, res, next) => {
  const { data, error } = parse(schemas[name], req.query);
  if (error) return next(error);
  req.validatedQuery = data;
  return next();
};

/** Params validation: controllers read `req.validatedParams`. */
const validateParams = (name) => (req, res, next) => {
  const { data, error } = parse(schemas[name], req.params);
  if (error) return next(error);
  req.validatedParams = data;
  return next();
};

module.exports = { validate, validateQuery, validateParams, meaningfulText };
