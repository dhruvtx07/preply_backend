const request = require('supertest');
const { createApp } = require('../app');
const { config } = require('../config/env');
const { resetDatabase } = require('./helpers/db');
const { get, assertSuccess, assertError } = require('./helpers/api');
const { createVerifiedUser, login } = require('./helpers/fixtures');

jest.mock('../services/ai.service', () => ({
  generateInterviewReport: jest.fn(),
  generateResumePdf: jest.fn(),
  verifyByokKey: jest.fn(),
}));
const aiService = require('../services/ai.service');

const app = createApp();
const BASE = '/api/v1';

const REPORT = {
  matchScore: 80,
  technicalQuestions: [{ question: 'Q1', intention: 'I1', answer: 'A1' }],
  behavioralQuestions: [{ question: 'Q2', intention: 'I2', answer: 'A2' }],
  skillGaps: [{ skill: 'testing', severity: 'low' }],
  preparationPlan: [{ day: 1, focus: 'basics', tasks: ['review'] }],
  title: 'Backend Engineer',
};

const originalByokEnabled = config.byok.enabled;

beforeEach(async () => {
  config.byok.enabled = true;
  await resetDatabase();
  aiService.generateInterviewReport.mockReset();
  aiService.generateResumePdf.mockReset();
  aiService.verifyByokKey.mockReset();
  aiService.verifyByokKey.mockResolvedValue(true);
});

afterEach(() => {
  config.byok.enabled = originalByokEnabled;
});

describe('BYOK feature toggle (BYOK_ENABLED)', () => {
  it('allows saving/clearing an API key and bypasses plan quota when enabled', async () => {
    const user = await createVerifiedUser();
    const { accessCookie } = await login(user);
    aiService.generateInterviewReport.mockResolvedValue(REPORT);

    const saveRes = await request(app)
      .put(`${BASE}/auth/me/ai-key`)
      .set('Cookie', accessCookie)
      .send({ apiKey: 'AIzaTestPersonalKeyValue_1234567890' });
    const saveBody = assertSuccess(saveRes, 200);
    expect(aiService.verifyByokKey).toHaveBeenCalledWith(
      'AIzaTestPersonalKeyValue_1234567890',
      expect.objectContaining({ userId: expect.any(Number) }),
    );
    expect(saveBody.data.user.hasByokKey).toBe(true);
    expect(saveBody.data.user.byokKeyHint).toBe('...7890');

    const genRes = await request(app)
      .post(`${BASE}/interview`)
      .set('Cookie', accessCookie)
      .field('jobDescription', 'Backend Engineer with Node.js')
      .field('selfDescription', '4 years Node.js experience');
    assertSuccess(genRes, 201);
    expect(aiService.generateInterviewReport).toHaveBeenCalledWith(
      expect.objectContaining({ apiKey: 'AIzaTestPersonalKeyValue_1234567890' }),
    );

    const usageRes = await get('/usage/ai_request', accessCookie);
    expect(usageRes.body.data.periods.daily.used).toBe(0);

    const delRes = await request(app)
      .delete(`${BASE}/auth/me/ai-key`)
      .set('Cookie', accessCookie);
    const delBody = assertSuccess(delRes, 200);
    expect(delBody.data.user.hasByokKey).toBe(false);
    expect(delBody.data.user.byokKeyHint).toBeNull();
  });

  it('blocks key endpoints, hides key status, and ignores stored keys when disabled', async () => {
    const user = await createVerifiedUser();
    const { accessCookie } = await login(user);
    aiService.generateInterviewReport.mockResolvedValue(REPORT);

    // Save while enabled, then disable the feature flag
    assertSuccess(
      await request(app)
        .put(`${BASE}/auth/me/ai-key`)
        .set('Cookie', accessCookie)
        .send({ apiKey: 'AIzaStoredBeforeDisable_9876543210' }),
      200,
    );

    config.byok.enabled = false;

    const saveBlocked = await request(app)
      .put(`${BASE}/auth/me/ai-key`)
      .set('Cookie', accessCookie)
      .send({ apiKey: 'AIzaAnotherAttempt_123456789012345' });
    assertError(saveBlocked, 403, 'BYOK_DISABLED');

    const clearBlocked = await request(app)
      .delete(`${BASE}/auth/me/ai-key`)
      .set('Cookie', accessCookie);
    assertError(clearBlocked, 403, 'BYOK_DISABLED');

    const meRes = await get('/auth/me', accessCookie);
    const meBody = assertSuccess(meRes, 200);
    expect(meBody.data.user.hasByokKey).toBe(false);
    expect(meBody.data.user.byokKeyHint).toBeNull();

    const genRes = await request(app)
      .post(`${BASE}/interview`)
      .set('Cookie', accessCookie)
      .field('jobDescription', 'Backend Engineer with Node.js')
      .field('selfDescription', '4 years Node.js experience');
    assertSuccess(genRes, 201);
    expect(aiService.generateInterviewReport).toHaveBeenCalledWith(
      expect.objectContaining({ apiKey: null }),
    );

    const usageRes = await get('/usage/ai_request', accessCookie);
    expect(usageRes.body.data.periods.daily.used).toBe(1);
  });
});
