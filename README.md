# PrepLy API

The PrepLy backend is an Express API for authentication, subscriptions and usage quotas, AI-powered interview-prep reports, tailored resume PDF export, and background job updates.

## Stack

- Node.js 18+ and Express
- MariaDB with Sequelize migrations
- Gemini via `@google/genai`
- Cookie-based JWT access and refresh sessions
- Zod request validation, Multer PDF upload, Nodemailer/Brevo email delivery
- Puppeteer PDF rendering and Winston application logs

## Features

- Email/password signup, email verification, password reset, refresh-token rotation, and Google OAuth
- Plan subscriptions, quota windows, payments webhook seam, and server-side usage enforcement
- Asynchronous interview-report generation: `POST /interview?async=true` returns a job immediately
- Server-Sent Events (SSE) for job stages and completion, plus `/interview/pending` recovery after reload/offline time
- Input quality checks before Gemini is called, PDF-text extraction, idempotency keys, cancellation, and report history
- Resume PDF caching: later downloads return the stored PDF rather than repeating Gemini and Chromium work
- Optional BYOK (Bring Your Own Gemini API key), encrypted at rest and verified before saving
- AI interaction telemetry, including safe BYOK verification metadata. API keys, headers, and raw sensitive payloads are never stored in that telemetry.

## Prerequisites

- Node.js 18 or later
- MariaDB 10.6+ (or compatible MySQL setup configured through Sequelize)
- A Gemini API key for server-managed AI generation, unless every user supplies BYOK
- Optional: Brevo SMTP credentials for transactional email; Google OAuth credentials for Google sign-in

## Quick start

```bash
cd backend
npm install
Copy-Item .env.example .env
```

Update `.env` with at least `DB_*`, `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`, and `GOOGLE_GENAI_API_KEY`, then create the database and run migrations:

```bash
npm run migrate
npm run seed:plans
npm run dev
```

The API runs on `http://localhost:4000` by default. Configure the frontend origin with `CORS_ORIGIN=http://localhost:5173`.

> PowerShell uses `Copy-Item`; on macOS/Linux use `cp .env.example .env`.

## Commands

| Command | Purpose |
| --- | --- |
| `npm run dev` | Run with Node watch mode. |
| `npm start` | Run the API normally. |
| `npm run migrate` | Apply Sequelize migrations. |
| `npm run migrate:undo` | Undo the latest migration. |
| `npm run seed:plans` | Seed default plans and limits. |
| `npm run seed:throttle` | Seed throttle settings. |
| `npm run test` | Run the Jest suite. |
| `npm run provision:subscriptions` | Provision missing subscriptions for existing users. |
| `npm run expire:subscriptions` | Run subscription-expiry maintenance. |

## Important environment variables

Copy `.env.example`; it is the authoritative complete list. The main settings are:

| Variable | Purpose |
| --- | --- |
| `PORT`, `FRONTEND_URL`, `CORS_ORIGIN` | API listener and browser integration. |
| `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME`, `DB_DIALECT` | MariaDB connection. |
| `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET` | Required session-signing secrets. Use long random values in production. |
| `GOOGLE_GENAI_API_KEY`, `GEMINI_MODEL` | Server-managed Gemini credentials and model. |
| `BYOK_ENABLED` | Enables users to securely save and use their own Gemini key. |
| `AI_*` | Maximum input sizes and bounded report output size. |
| `BREVO_SMTP_*`, `MAIL_FROM`, `BRAND_NAME`, `MAIL_TEMPLATE_PREFIX` | Transactional email delivery and branded templates. |
| `USAGE_*` | Quota-window behavior and the per-operation quantity guardrail. |
| `ERROR_EMAIL_TO`, `LOGS_DIR` | Operational alert recipients and local log location. |

Never commit `.env`, JWT secrets, SMTP credentials, or Gemini keys.

## API overview

All routes below are prefixed with `/api/v1`.

| Area | Selected endpoints |
| --- | --- |
| Auth | `POST /auth/register`, `/auth/login`, `/auth/verify-email`, `/auth/refresh`, `/auth/logout`; `GET /auth/me` |
| BYOK | `PUT /auth/me/ai-key`, `DELETE /auth/me/ai-key` |
| Interview reports | `POST /interview?async=true`, `GET /interview`, `GET /interview/report/:interviewId`, `POST /interview/report/:interviewId/cancel` |
| Live job updates | `GET /interview/events` (SSE), `GET /interview/pending`, `POST /interview/report/:interviewId/seen` |
| Resume export | `POST /interview/resume/pdf/:interviewId` |

Authenticated requests use httpOnly cookies. The frontend sends requests with credentials enabled; do not place JWTs in browser storage.

## Background report flow

1. The client submits multipart data with `jobDescription`, optional `selfDescription`, optional PDF `resume`, and an idempotency key.
2. The API validates meaningful text and extracts PDF text before creating a queued report row.
3. The browser receives `202 Accepted` and continues independently of Gemini latency.
4. Generation stages and final state are broadcast through authenticated SSE.
5. On reconnect, reload, or offline recovery, `GET /interview/pending` returns active jobs and unseen completed/failed reports.

## Observability and data safety

- Application logs default to `backend/logs` unless `LOGS_DIR` is configured.
- `ai_interaction_logs` records AI operation timing and outcomes for diagnostics.
- BYOK verification telemetry records only safe metadata such as the model, duration, upstream status/category, and result. It never records the submitted API key.
- Avoid retaining prompt/response telemetry longer than your privacy policy permits, since interview inputs can contain personal information.

## Tests

The test environment uses `.env.test` and its own database configuration. Ensure the test database is safe to recreate, then run:

```bash
npm test
```
