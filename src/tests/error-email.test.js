const request = require('supertest');
const { ApiError } = require('../utils/error');
const { errorHandler } = require('../utils/error-handler');
const mailService = require('../services/mail.service');
const { config } = require('../config/env');

const fakeRes = () => {
  const res = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const setRecipients = (value) => { config.mail.errorTo = value; };
const lastMail = () => mailService.sentMails[mailService.sentMails.length - 1];

describe('sendErrorEmail', () => {
  afterEach(() => setRecipients([]));

  it('sends (simulated in test env) to the ERROR_EMAIL_TO recipients', async () => {
    setRecipients(['alerts@test.local']);
    const before = mailService.sentMails.length;

    await mailService.sendErrorEmail({ subject: 'Test alert', body: 'line1\nline2' });

    expect(mailService.sentMails.length).toBe(before + 1);
    const mail = lastMail();
    expect(mail.to).toBe('alerts@test.local');
    expect(mail.subject).toBe('[PrepLy · test] Test alert'); // brand + env tag helps triage in the inbox
    expect(mail.html).toContain('line1');
    expect(mail.html).toContain('line2');
  });

  it('skips entirely when no recipient is configured', async () => {
    setRecipients([]);
    const before = mailService.sentMails.length;

    const out = await mailService.sendErrorEmail({ subject: 'No recipients', body: 'x' });

    expect(out).toEqual({ skipped: true });
    expect(mailService.sentMails.length).toBe(before);
  });
});

describe('errorHandler → error email', () => {
  afterEach(() => setRecipients([]));

  it('5xx triggers an alert email with path, time, user id, ip, message and stack', async () => {
    setRecipients(['alerts@test.local']);
    const before = mailService.sentMails.length;

    errorHandler(
      new Error('boom'),
      { method: 'GET', originalUrl: '/api/v1/x', ip: '10.0.0.9', user: { sub: 42 }, id: 'req-abc' },
      fakeRes(),
      jest.fn(),
    );

    // fire-and-forget promises — let the microtasks flush
    await new Promise(setImmediate);

    expect(mailService.sentMails.length).toBe(before + 1);
    const mail = lastMail();
    expect(mail.subject).toContain('500 INTERNAL_ERROR');
    expect(mail.subject).toContain('GET /api/v1/x');
    const html = mail.html;
    expect(html).toMatch(/Time:\s+\d{4}-\d{2}-\d{2}T/); // timestamp
    expect(html).toContain('Path:    /api/v1/x');
    expect(html).toContain('User ID: 42');
    expect(html).toContain('IP:      10.0.0.9');
    expect(html).toContain('Message: boom');
    expect(html).toContain('Stack:');
    expect(html).toContain('at '); // stack frames included
  });

  it('5xx alert falls back to n/a for fields with no request context', async () => {
    setRecipients(['alerts@test.local']);
    const before = mailService.sentMails.length;

    errorHandler(new Error('no context'), undefined, fakeRes(), jest.fn());

    await new Promise(setImmediate);

    expect(mailService.sentMails.length).toBe(before + 1);
    const html = lastMail().html;
    expect(html).toContain('Path:    n/a');
    expect(html).toContain('User ID: n/a');
    expect(html).toContain('IP:      n/a');
    expect(html).toContain('Message: no context');
  });

  it('4xx never triggers an alert email', async () => {
    setRecipients(['alerts@test.local']);
    const before = mailService.sentMails.length;

    errorHandler(new ApiError(401, 'UNAUTHORIZED', 'no'), { method: 'GET', originalUrl: '/x' }, fakeRes(), jest.fn());

    await new Promise(setImmediate);

    expect(mailService.sentMails.length).toBe(before);
  });
});

describe('health/db down → error email', () => {
  afterEach(() => setRecipients([]));

  it('checkDatabase throws → central handler emails the alert', async () => {
    setRecipients(['alerts@test.local']);
    const before = mailService.sentMails.length;

    const { createApp } = require('../app');
    const { sequelize } = require('../config/database');
    const authenticate = jest.spyOn(sequelize, 'authenticate')
      .mockRejectedValue(new Error('ECONNREFUSED test'));

    try {
      const res = await request(createApp()).get('/health/db');
      await new Promise(setImmediate);

      expect(res.status).toBe(503);
      expect(res.body.error.code).toBe('DB_UNAVAILABLE');
      expect(res.body.error.details.connected).toBe(false);

      expect(mailService.sentMails.length).toBe(before + 1);
      const mail = lastMail();
      expect(mail.subject).toContain('503 DB_UNAVAILABLE');
      expect(mail.subject).toContain('/health/db');
      expect(mail.html).toContain('ECONNREFUSED'); // details are now part of the alert body
    } finally {
      authenticate.mockRestore();
    }
  });
});
