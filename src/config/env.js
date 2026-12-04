// Test env uses its own database + secrets: .env loads first, .env.test overrides when NODE_ENV=test
// Paths resolved from this file's location — CWD-independent (jest globalSetup runs elsewhere)

// Single source of truth for ALL timestamps = UTC.
// Must run before anything else formats a Date (winston, HTTP headers, new Date()).
process.env.TZ = 'UTC';

const path = require('path');

const loadDotEnv = () => {
  const dotenv = require('dotenv');
  const envFile = path.resolve(__dirname, '../../.env');
  const testEnvFile = path.resolve(__dirname, '../../.env.test');
  dotenv.config({ path: envFile });
  if (process.env.NODE_ENV === 'test') {
    dotenv.config({ path: testEnvFile, override: true });
  }
};

loadDotEnv();

const toInt = (value, fallback) => (Number.isNaN(Number(value)) ? fallback : Number(value));

const toList = (value) => (value || '')
  .split(',')
  .map((item) => item.trim())
  .filter(Boolean);

const buildCors = () => ({
  origins: toList(process.env.CORS_ORIGIN || 'http://localhost:5173'),
});

const buildJwt = () => ({
  accessSecret: process.env.JWT_ACCESS_SECRET,
  refreshSecret: process.env.JWT_REFRESH_SECRET,
  accessTtlMinutes: toInt(process.env.ACCESS_TOKEN_TTL_MINUTES, 15),
  refreshTtlDays: toInt(process.env.REFRESH_TOKEN_TTL_DAYS, 7),
});

const buildDb = () => ({
  host: process.env.DB_HOST || '127.0.0.1',
  port: toInt(process.env.DB_PORT, 3306),
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || '',
  name: process.env.DB_NAME || 'auth_service',
  dialect: process.env.DB_DIALECT || 'mariadb',
  logQueries: process.env.DB_LOG_QUERIES !== 'false', // opt-in SQL echo (default: off)
});

const buildGoogle = () => ({
  clientId: process.env.GOOGLE_CLIENT_ID,
  clientSecret: process.env.GOOGLE_CLIENT_SECRET,
  redirectUri: process.env.GOOGLE_REDIRECT_URI,
});

const buildMail = () => ({
  smtpUser: process.env.BREVO_SMTP_USER,
  smtpKey: process.env.BREVO_SMTP_KEY,
  from: process.env.MAIL_FROM || 'PrepLy <no-reply@example.com>',
  // Template paths use a controlled identifier, never FRONTEND_URL. URLs can
  // contain slashes/query strings and must not influence filesystem paths.
  brandName: process.env.BRAND_NAME || 'PrepLy',
  templatePrefix: (process.env.MAIL_TEMPLATE_PREFIX || 'preply').replace(/[^a-z0-9-]/gi, '').toLowerCase() || 'preply',
  // Ops alert recipients (5xx, DB down, process crash) — comma-separated list.
  // Empty/undefined disables error emails entirely.
  errorTo: toList(process.env.ERROR_EMAIL_TO),
});

// Quota window mode:
//   anchored — a user's daily/monthly window opens on their first request and
//              resets every 24h / 1 month from that anchor (no fixed clock time)
//   calendar — fixed boundaries in USAGE_TIMEZONE (midnight / first of month)
const USAGE_PERIOD_MODES = ['calendar', 'anchored'];

const buildUsage = () => {
  const timezone = process.env.USAGE_TIMEZONE || 'Asia/Kolkata';
  // Fail fast on a typo — an invalid zone must never silently fall back to UTC.
  new Intl.DateTimeFormat('en-US', { timeZone: timezone });

  const periodMode = String(process.env.USAGE_PERIOD_MODE || 'anchored').toLowerCase();
  if (!USAGE_PERIOD_MODES.includes(periodMode)) {
    throw new Error(`USAGE_PERIOD_MODE must be one of: ${USAGE_PERIOD_MODES.join(', ')}`);
  }

  return {
    timezone,
    periodMode,
    maxQuantity: toInt(process.env.USAGE_MAX_QUANTITY, 1000),
    // Integration seam for features that are executed client-side. Real
    // server-side features should call usage.service directly instead.
    directConsumeEnabled: process.env.USAGE_DIRECT_CONSUME_ENABLED
      ? process.env.USAGE_DIRECT_CONSUME_ENABLED !== 'false'
      : !process.env.NODE_ENV || process.env.NODE_ENV !== 'production',
  };
};

const buildPayments = () => ({
  // No gateway is bundled. A configured gateway can call the signed webhook.
  provider: process.env.PAYMENT_PROVIDER || 'manual',
  webhookSecret: process.env.PAYMENT_WEBHOOK_SECRET || '',
});

const buildAi = () => ({
  googleGenAiApiKey: process.env.GOOGLE_GENAI_API_KEY,
  model: process.env.GEMINI_MODEL || 'gemini-3-flash-preview',
  maxResumeChars: Math.max(1000, toInt(process.env.AI_MAX_RESUME_CHARS, 12000)),
  maxJobDescriptionChars: Math.max(1000, toInt(process.env.AI_MAX_JOB_DESCRIPTION_CHARS, 12000)),
  maxSelfDescriptionChars: Math.max(500, toInt(process.env.AI_MAX_SELF_DESCRIPTION_CHARS, 4000)),
  technicalQuestionCount: Math.max(1, toInt(process.env.AI_TECHNICAL_QUESTION_COUNT, 5)),
  behavioralQuestionCount: Math.max(1, toInt(process.env.AI_BEHAVIORAL_QUESTION_COUNT, 3)),
  skillGapCount: Math.max(1, toInt(process.env.AI_SKILL_GAP_COUNT, 3)),
  preparationDayCount: Math.max(1, toInt(process.env.AI_PREPARATION_DAY_COUNT, 5)),
  tasksPerDay: Math.max(1, toInt(process.env.AI_TASKS_PER_DAY, 2)),
});

const buildByok = () => ({
  enabled: String(process.env.BYOK_ENABLED ?? 'true').trim().toLowerCase() !== 'false',
});

const buildInterview = () => ({
  historyPageSize: Math.min(100, Math.max(1, toInt(process.env.HISTORY_PAGE_SIZE, 10))),
});

const buildAuthThrottle = () => ({
  enabled: process.env.AUTH_THROTTLE_ENABLED !== 'false',
  strategy: 'progressive',
  resetPolicy: 'idle',
  baseDelaySeconds: toInt(process.env.AUTH_THROTTLE_BASE_DELAY_SECONDS, 30),
  multiplier: toInt(process.env.AUTH_THROTTLE_MULTIPLIER, 2),
  maxDelaySeconds: toInt(process.env.AUTH_THROTTLE_MAX_DELAY_SECONDS, 900),
  resetAfterSeconds: toInt(process.env.AUTH_THROTTLE_RESET_AFTER_SECONDS, 3600),
});

const buildLogsDir = () => {
  const raw = (process.env.LOGS_DIR || 'logs').trim();
  // Absolute paths pass through untouched; relative paths anchor to the service
  // root (backend/) — never to process.cwd(), so it resolves identically no
  // matter where node/npm is started from (jest globalSetup, pm2, terminal…).
  return path.isAbsolute(raw) ? raw : path.resolve(__dirname, '..', '..', raw);
};

const config = {
  env: process.env.NODE_ENV || 'development',
  isProd: process.env.NODE_ENV === 'production',
  isTest: process.env.NODE_ENV === 'test',
  port: toInt(process.env.PORT, 4000),
  frontendUrl: process.env.FRONTEND_URL || 'http://localhost:5173',
  projectName: process.env.PORJECT_NAME || 'PrepLy',
  cors: buildCors(),
  db: buildDb(),
  jwt: buildJwt(),
  google: buildGoogle(),
  mail: buildMail(),
  usage: buildUsage(),
  payments: buildPayments(),
  ai: buildAi(),
  byok: buildByok(),
  interview: buildInterview(),
  authThrottle: buildAuthThrottle(),
  // Log directory (app.log / error.log): LOGS_DIR, default `logs` in backend/
  logsDir: buildLogsDir(),
};

module.exports = { config };
