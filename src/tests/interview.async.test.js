/**
 * Async background interview report generation, SSE pings, pending/seen state,
 * cancellation, and server-restart stale-job recovery.
 */
const http = require('http');
const request = require('supertest');
const { createApp } = require('../app');
const { resetDatabase, disableThrottling } = require('./helpers/db');
const { get, post, assertSuccess, assertError } = require('./helpers/api');
const { createVerifiedUser, login } = require('./helpers/fixtures');

jest.mock('../services/ai.service', () => ({
  generateInterviewReport: jest.fn(),
  generateResumePdf: jest.fn(),
}));

const aiService = require('../services/ai.service');
const interviewService = require('../services/interview.service');
const interviewEvents = require('../services/interview-events.service');
const { InterviewReport } = require('../models');

const app = createApp();
const BASE = '/api/v1';

const REPORT = {
  matchScore: 86,
  technicalQuestions: [{ question: 'Q1', intention: 'I1', answer: 'A1' }],
  behavioralQuestions: [{ question: 'Q2', intention: 'I2', answer: 'A2' }],
  skillGaps: [{ skill: 'distributed caching', severity: 'medium' }],
  preparationPlan: [{ day: 1, focus: 'architecture', tasks: ['review caching'] }],
  title: 'Staff Frontend Engineer',
};

const generatePayload = {
  jobDescription: 'Staff Frontend Engineer owning web performance and architecture.',
  selfDescription: '7 years React, TypeScript, and Node.js.',
};

const authedUser = async (overrides = {}) => {
  const user = await createVerifiedUser(overrides);
  const { accessCookie } = await login(user);
  return { user, accessCookie };
};

const postMultipart = (url, fields = {}, cookie = null, headers = {}) => {
  const req = request(app).post(`${BASE}${url}`);
  if (cookie) req.set('Cookie', cookie);
  Object.entries(headers).forEach(([name, value]) => req.set(name, value));
  Object.entries(fields).forEach(([name, value]) => req.field(name, value));
  return req;
};

/** Parse raw SSE wire format frames into `{ event, data }`. */
const parseSseFrames = (buffer) => {
  const frames = [];
  const rawEvents = buffer.split('\n\n');
  const remainder = rawEvents.pop() ?? '';
  for (const chunk of rawEvents) {
    const lines = chunk.split('\n').filter((line) => line && !line.startsWith(':'));
    if (!lines.length) continue;
    let event = 'message';
    const dataLines = [];
    for (const line of lines) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (dataLines.length) {
      frames.push({ event, data: JSON.parse(dataLines.join('\n')) });
    }
  }
  return { frames, remainder };
};

beforeEach(async () => {
  await interviewService.waitForActiveJobs();
  interviewEvents.closeAll();
  await resetDatabase();
  await disableThrottling();
  aiService.generateInterviewReport.mockReset();
  aiService.generateResumePdf.mockReset();
});

afterEach(async () => {
  await interviewService.waitForActiveJobs();
  interviewEvents.closeAll();
});

describe('Async interview generation + SSE + pending/seen lifecycle', () => {
  it('returns 202 immediately, streams stage/ready pings over SSE, charges quota, and tracks unseen until marked seen', async () => {
    const { accessCookie } = await authedUser();

    let releaseAi;
    const aiGate = new Promise((resolve) => { releaseAi = resolve; });
    aiService.generateInterviewReport.mockImplementation(async ({ onStage }) => {
      onStage?.('technical');
      await aiGate;
      onStage?.('plan');
      return REPORT;
    });

    const server = app.listen(0);
    const { port } = server.address();
    const receivedEvents = [];

    let sseReq;
    try {
      await new Promise((resolveReady, rejectReady) => {
        let buffer = '';
        sseReq = http.get(
          `http://127.0.0.1:${port}${BASE}/interview/events`,
          { headers: { Cookie: accessCookie } },
          (res) => {
            expect(res.statusCode).toBe(200);
            expect(res.headers['content-type']).toMatch(/text\/event-stream/);
            res.setEncoding('utf8');
            res.on('data', (chunk) => {
              buffer += chunk;
              const parsed = parseSseFrames(buffer);
              buffer = parsed.remainder;
              for (const frame of parsed.frames) {
                receivedEvents.push(frame);
                if (frame.event === 'connected') resolveReady();
              }
            });
            res.on('error', rejectReady);
          },
        );
        sseReq.on('error', rejectReady);
      });

      const enqueueRes = await postMultipart('/interview?async=true', generatePayload, accessCookie, {
        'Idempotency-Key': 'async-key-0001',
      });
      const enqueueBody = assertSuccess(enqueueRes, 202);
      const reportId = enqueueBody.data.interviewReport.id;
      expect(enqueueBody.data.interviewReport.status).toBe('processing');
      expect(enqueueBody.data.interviewReport.stage).toBe('queued');

      // Pending reflects the active job before AI finishes.
      const pendingWhileRunning = assertSuccess(await get('/interview/pending', accessCookie));
      expect(pendingWhileRunning.data.activeCount).toBe(1);
      expect(pendingWhileRunning.data.unseenCount).toBe(0);

      // Finish AI generation and wait for the ready SSE frame.
      releaseAi();
      await interviewService.waitForActiveJobs();

      // Wait briefly for socket data flush.
      await new Promise((resolve) => { setTimeout(resolve, 40); });

      const stages = receivedEvents
        .filter((e) => e.event === 'report_update')
        .map((e) => `${e.data.interviewReport.status}:${e.data.interviewReport.stage}`);
      expect(stages).toContain('processing:technical');
      expect(stages).toContain('ready:completed');

      const pendingAfterDone = assertSuccess(await get('/interview/pending', accessCookie));
      expect(pendingAfterDone.data.activeCount).toBe(0);
      expect(pendingAfterDone.data.unseenCount).toBe(1);
      expect(pendingAfterDone.data.interviewReports[0].title).toBe(REPORT.title);
      expect(pendingAfterDone.data.interviewReports[0].seenAt).toBeNull();

      // Quota was charged once after completion.
      const usageRes = assertSuccess(await get('/usage/ai_request', accessCookie));
      expect(usageRes.data.periods.daily.used).toBe(1);

      // Idempotent replay returns the already-finished report without re-running AI.
      const replayRes = await postMultipart('/interview?async=true', generatePayload, accessCookie, {
        'Idempotency-Key': 'async-key-0001',
      });
      const replayBody = assertSuccess(replayRes, 200);
      expect(replayBody.data.interviewReport.id).toBe(reportId);
      expect(replayBody.data.interviewReport.status).toBe('ready');
      expect(aiService.generateInterviewReport).toHaveBeenCalledTimes(1);

      // Mark seen clears unseenCount and emits report_seen.
      const seenRes = assertSuccess(await post(`/interview/report/${reportId}/seen`, {}, accessCookie));
      expect(seenRes.data.seenAt).toBeTruthy();

      const pendingAfterSeen = assertSuccess(await get('/interview/pending', accessCookie));
      expect(pendingAfterSeen.data.unseenCount).toBe(0);
    } finally {
      if (sseReq) sseReq.destroy();
      interviewEvents.closeAll();
      await new Promise((resolve) => { server.close(resolve); });
    }
  });

  it('marks background job as failed when AI fails and does not charge quota', async () => {
    const { accessCookie } = await authedUser();
    const err = new Error('Provider down');
    err.code = 'AI_GENERATION_FAILED';
    aiService.generateInterviewReport.mockRejectedValue(err);

    const enqueueRes = await postMultipart('/interview?async=true', generatePayload, accessCookie);
    const { id } = assertSuccess(enqueueRes, 202).data.interviewReport;

    await interviewService.waitForActiveJobs();

    const detail = assertSuccess(await get(`/interview/report/${id}`, accessCookie));
    expect(detail.data.interviewReport.status).toBe('failed');
    expect(detail.data.interviewReport.errorCode).toBe('AI_GENERATION_FAILED');
    expect(detail.data.interviewReport.seenAt).toBeNull();

    const usageRes = assertSuccess(await get('/usage/ai_request', accessCookie));
    expect(usageRes.data.periods.daily.used).toBe(0);
  });

  it('cancels an active job without charging quota or leaving an unseen badge', async () => {
    const { accessCookie } = await authedUser();
    let releaseAi;
    aiService.generateInterviewReport.mockImplementation(() => new Promise((resolve) => {
      releaseAi = () => resolve(REPORT);
    }));

    const enqueueRes = await postMultipart('/interview?async=true', generatePayload, accessCookie);
    const { id } = assertSuccess(enqueueRes, 202).data.interviewReport;

    const cancelRes = assertSuccess(await post(`/interview/report/${id}/cancel`, {}, accessCookie));
    expect(cancelRes.data.interviewReport.status).toBe('failed');
    expect(cancelRes.data.interviewReport.errorCode).toBe('CANCELED');

    releaseAi?.();
    await interviewService.waitForActiveJobs();

    const pending = assertSuccess(await get('/interview/pending', accessCookie));
    expect(pending.data.activeCount).toBe(0);
    expect(pending.data.unseenCount).toBe(0);

    const usageRes = assertSuccess(await get('/usage/ai_request', accessCookie));
    expect(usageRes.data.periods.daily.used).toBe(0);
  });

  it('recovers stale queued/processing rows on server startup', async () => {
    const { user } = await authedUser();
    const stale = await InterviewReport.create({
      userId: user.publicUser.id,
      title: 'Interrupted Role',
      jobDescription: 'Some JD',
      status: 'processing',
      stage: 'technical',
      startedAt: new Date(),
    });

    const recovered = await interviewService.recoverStaleJobs();
    expect(recovered).toBe(1);

    await stale.reload();
    expect(stale.status).toBe('failed');
    expect(stale.errorCode).toBe('SERVER_RESTARTED');
  });

  it('scopes pending, seen, cancel, and SSE endpoints to the authenticated owner', async () => {
    assertError(await get('/interview/pending'), 401);
    assertError(await get('/interview/events'), 401);

    const owner = await authedUser({ email: 'owner-async@example.com', name: 'Owner' });
    const other = await authedUser({ email: 'other-async@example.com', name: 'Other' });

    aiService.generateInterviewReport.mockResolvedValue(REPORT);
    const created = assertSuccess(await postMultipart('/interview?async=true', generatePayload, owner.accessCookie), 202);
    const reportId = created.data.interviewReport.id;
    await interviewService.waitForActiveJobs();

    assertError(await post(`/interview/report/${reportId}/seen`, {}, other.accessCookie), 404, 'NOT_FOUND');
    assertError(await post(`/interview/report/${reportId}/cancel`, {}, other.accessCookie), 404, 'NOT_FOUND');
  });
});
