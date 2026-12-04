/**
 * Interview reports — generation (billable `ai_request`), idempotency,
 * ownership scoping, quota rejection cleanup, progressive throttling.
 * The external AI service is mocked; everything below it (auth, guards,
 * usage counters, throttle state, persistence) is exercised for real.
 */
const request = require('supertest');
const { createApp } = require('../app');
const { resetDatabase, disableThrottling } = require('./helpers/db');
const { post, get, assertSuccess, assertError, extractCookie } = require('./helpers/api');
const { createVerifiedUser, login } = require('./helpers/fixtures');

jest.mock('../services/ai.service', () => ({
  generateInterviewReport: jest.fn(),
  generateResumePdf: jest.fn(),
}));
const aiService = require('../services/ai.service');
const { InterviewReport, Plan, PlanLimit } = require('../models');

const app = createApp();
const BASE = '/api/v1';

const REPORT = {
  matchScore: 82,
  technicalQuestions: [{ question: 'Q1', intention: 'I1', answer: 'A1' }],
  behavioralQuestions: [{ question: 'Q2', intention: 'I2', answer: 'A2' }],
  skillGaps: [{ skill: 'system design', severity: 'high' }],
  preparationPlan: [{ day: 1, focus: 'arrays', tasks: ['solve 5 problems'] }],
  title: 'Senior Frontend Engineer',
};

beforeEach(async () => {
  await resetDatabase();
  aiService.generateInterviewReport.mockReset();
  aiService.generateResumePdf.mockReset();
});

/** Multipart POST helper (multer runs before zod validation). */
const postMultipart = (url, fields = {}, file = null, cookie = null, headers = {}) => {
  const req = request(app).post(`${BASE}${url}`);
  if (cookie) req.set('Cookie', cookie);
  Object.entries(headers).forEach(([name, value]) => req.set(name, value));
  Object.entries(fields).forEach(([name, value]) => req.field(name, value));
  if (file) req.attach(file.field, file.buffer, { filename: file.filename, contentType: file.contentType });
  return req;
};

const authedUser = async (overrides = {}) => {
  const user = await createVerifiedUser(overrides);
  const { accessCookie } = await login(user);
  return { user, accessCookie };
};

const generatePayload = {
  jobDescription: 'Senior Frontend Engineer at a product company. React, TypeScript, system design.',
  selfDescription: '5 years of frontend experience, React and TypeScript.',
};

describe('POST /api/v1/interview (generate)', () => {
  it('happy path: generates a report from a self description and persists it', async () => {
    const { accessCookie } = await authedUser();
    aiService.generateInterviewReport.mockResolvedValue(REPORT);

    const res = await postMultipart('/interview', generatePayload, null, accessCookie);
    const body = assertSuccess(res, 201);

    expect(aiService.generateInterviewReport).toHaveBeenCalledTimes(1);
    expect(body.data.interviewReport.id).toBeGreaterThan(0);
    expect(body.data.interviewReport.title).toBe(REPORT.title);
    expect(body.data.interviewReport.matchScore).toBe(82);
    expect(body.data.interviewReport.technicalQuestions).toHaveLength(1);

    const row = await InterviewReport.findOne();
    expect(row).toBeTruthy();
    expect(Number(row.userId)).toBeGreaterThan(0);
  });

  it('negative: 401 without an access token', async () => {
    const res = await postMultipart('/interview', generatePayload);
    assertError(res, 401);
  });

  it('negative: 400 when the job description is missing', async () => {
    const { accessCookie } = await authedUser();
    const res = await postMultipart('/interview', { selfDescription: 'hi' }, null, accessCookie);
    const body = assertError(res, 400, 'BAD_REQUEST');
    expect(body.error.details.some((detail) => detail.field === 'jobDescription')).toBe(true);
    expect(aiService.generateInterviewReport).not.toHaveBeenCalled();
  });

  it('negative: rejects placeholder job descriptions before parsing a resume or calling AI', async () => {
    const { accessCookie } = await authedUser();
    const res = await postMultipart('/interview', {
      jobDescription: '..',
      selfDescription: 'Five years building web applications with React.',
    }, {
      field: 'resume',
      buffer: Buffer.from('not parsed because validation must reject first'),
      filename: 'resume.pdf',
      contentType: 'application/pdf',
    }, accessCookie);
    const body = assertError(res, 400, 'BAD_REQUEST');
    expect(body.error.details.some((detail) => detail.field === 'jobDescription')).toBe(true);
    expect(aiService.generateInterviewReport).not.toHaveBeenCalled();
  });

  it('negative: 400 when neither resume nor self description is provided', async () => {
    const { accessCookie } = await authedUser();
    const res = await postMultipart('/interview', {
      jobDescription: 'Backend engineer role',
    }, null, accessCookie);
    const body = assertError(res, 400, 'BAD_REQUEST');
    // details is an object ({ field }) for service-level errors, an array for zod ones.
    const fields = Array.isArray(body.error.details)
      ? body.error.details.map((detail) => detail.field)
      : [body.error.details?.field].filter(Boolean);
    expect(fields).toContain('selfDescription');
    expect(aiService.generateInterviewReport).not.toHaveBeenCalled();
  });

  it('negative: 400 when the uploaded resume is not a PDF', async () => {
    const { accessCookie } = await authedUser();
    const res = await postMultipart('/interview', generatePayload, {
      field: 'resume',
      buffer: Buffer.from('not a pdf'),
      filename: 'resume.docx',
      contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    }, accessCookie);
    assertError(res, 400, 'BAD_REQUEST');
    expect(aiService.generateInterviewReport).not.toHaveBeenCalled();
  });

  it('idempotency: a replayed Idempotency-Key returns the original report without re-running the AI', async () => {
    const { accessCookie } = await authedUser();
    aiService.generateInterviewReport.mockResolvedValue(REPORT);
    const key = 'interview-gen-0001';

    const first = await postMultipart('/interview', generatePayload, null, accessCookie, { 'Idempotency-Key': key });
    assertSuccess(first, 201);

    const second = await postMultipart('/interview', generatePayload, null, accessCookie, { 'Idempotency-Key': key });
    assertSuccess(second, 201);

    expect(aiService.generateInterviewReport).toHaveBeenCalledTimes(1); // AI ran exactly once
    const rows = await InterviewReport.findAll();
    expect(rows).toHaveLength(1); // and exactly one report exists
    expect(second.body.data.interviewReport.id).toBe(first.body.data.interviewReport.id);
  });

  it('quota: consumes ai_request (daily + monthly counters)', async () => {
    const { accessCookie } = await authedUser();
    await disableThrottling();
    aiService.generateInterviewReport.mockResolvedValue(REPORT);

    await postMultipart('/interview', generatePayload, null, accessCookie);

    const usageRes = await get('/usage/ai_request', accessCookie);
    const body = assertSuccess(usageRes);
    expect(body.data.periods.daily.used).toBe(1);
    expect(body.data.periods.daily.limit).toBe(5); // FREE plan baseline
    expect(body.data.periods.monthly.used).toBe(1);
  });

  it('quota rejection: 429 USAGE_LIMIT_EXCEEDED and no orphan report row is left behind', async () => {
    const { accessCookie } = await authedUser();
    await disableThrottling();
    aiService.generateInterviewReport.mockResolvedValue(REPORT);

    // Exhaust the FREE daily ai_request quota.
    const plan = await Plan.findOne({ where: { code: 'FREE' } });
    await PlanLimit.update({ limitValue: 0 }, { where: { planId: plan.id, feature: 'ai_request', period: 'daily' } });

    const res = await postMultipart('/interview', generatePayload, null, accessCookie);
    assertError(res, 429, 'USAGE_LIMIT_EXCEEDED');

    // The AI ran, but the finalize rejection removed the unpaid row.
    const rows = await InterviewReport.findAll();
    expect(rows).toHaveLength(0);
  });

  it('throttle: a second immediate generation hits the progressive cooldown (429) without consuming quota', async () => {
    const { accessCookie } = await authedUser();
    aiService.generateInterviewReport.mockResolvedValue(REPORT);

    const first = await postMultipart('/interview', generatePayload, null, accessCookie);
    assertSuccess(first, 201);

    const second = await postMultipart('/interview', generatePayload, null, accessCookie);
    const body = assertError(second, 429, 'PROGRESSIVE_THROTTLE_ACTIVE');
    expect(body.error.details.retryAfterSeconds).toBeGreaterThan(0);
    expect(second.headers['retry-after']).toBeTruthy();

    // Blocked attempt: no quota, no streak, no report row.
    expect(aiService.generateInterviewReport).toHaveBeenCalledTimes(1);
    expect(await InterviewReport.count()).toBe(1);

    const usageRes = await get('/usage/ai_request', accessCookie);
    expect(usageRes.body.data.periods.daily.used).toBe(1);
  });
});

describe('GET /api/v1/interview (list + detail + ownership)', () => {
  it('negative: 401 without an access token', async () => {
    assertError(await get('/interview'), 401);
  });

  it('lists only the authenticated user\'s reports, newest first', async () => {
    const owner = await authedUser({ email: 'owner@example.com', name: 'Owner' });
    const other = await authedUser({ email: 'other@example.com', name: 'Other' });
    aiService.generateInterviewReport.mockResolvedValue(REPORT);

    await postMultipart('/interview', generatePayload, null, owner.accessCookie);
    await postMultipart('/interview', { ...generatePayload, jobDescription: 'Second role' }, null, other.accessCookie);

    const res = await get('/interview', owner.accessCookie);
    const body = assertSuccess(res);
    expect(body.data.interviewReports).toHaveLength(1);
    expect(body.data.interviewReports[0].title).toBe(REPORT.title);
    expect(body.data.interviewReports[0]).not.toHaveProperty('resume'); // list shape is lightweight
  });

  it('negative: another user\'s report is 404, never leaked', async () => {
    const owner = await authedUser({ email: 'owner@example.com', name: 'Owner' });
    const other = await authedUser({ email: 'other@example.com', name: 'Other' });
    aiService.generateInterviewReport.mockResolvedValue(REPORT);

    const created = await postMultipart('/interview', generatePayload, null, owner.accessCookie);
    const reportId = created.body.data.interviewReport.id;

    const res = await get(`/interview/report/${reportId}`, other.accessCookie);
    assertError(res, 404, 'NOT_FOUND');
  });

  it('negative: 400 for a non-numeric report id', async () => {
    const { accessCookie } = await authedUser();
    const res = await get('/interview/report/not-a-number', accessCookie);
    assertError(res, 400, 'BAD_REQUEST');
  });
});

describe('POST /api/v1/interview/resume/pdf/:interviewId', () => {
  it('returns raw application/pdf bytes even when renderer returns a Uint8Array', async () => {
    const { accessCookie } = await authedUser();
    aiService.generateInterviewReport.mockResolvedValue(REPORT);

    const created = await postMultipart('/interview', generatePayload, null, accessCookie);
    const reportId = created.body.data.interviewReport.id;

    // Simulate Puppeteer v24+ returning a Uint8Array instead of a Node Buffer
    const fakePdf = Uint8Array.from(Buffer.from('%PDF-1.4\n%fake-pdf-body\n%%EOF'));
    aiService.generateResumePdf.mockResolvedValue(fakePdf);

    const res = await request(app)
      .post(`${BASE}/interview/resume/pdf/${reportId}`)
      .set('Cookie', accessCookie)
      .buffer(true)
      .parse((resStream, callback) => {
        const chunks = [];
        resStream.on('data', (chunk) => chunks.push(chunk));
        resStream.on('end', () => callback(null, Buffer.concat(chunks)));
      });

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/application\/pdf/);
    expect(res.headers['content-disposition']).toContain(`filename="resume_${reportId}.pdf"`);
    expect(Buffer.isBuffer(res.body)).toBe(true);
    expect(res.body.toString('utf8', 0, 8)).toBe('%PDF-1.4');

    const cachedRes = await request(app)
      .post(`${BASE}/interview/resume/pdf/${reportId}`)
      .set('Cookie', accessCookie)
      .buffer(true)
      .parse((resStream, callback) => {
        const chunks = [];
        resStream.on('data', (chunk) => chunks.push(chunk));
        resStream.on('end', () => callback(null, Buffer.concat(chunks)));
      });
    expect(cachedRes.status).toBe(200);
    expect(cachedRes.body.equals(res.body)).toBe(true);
    expect(aiService.generateResumePdf).toHaveBeenCalledTimes(1);
  });
});
