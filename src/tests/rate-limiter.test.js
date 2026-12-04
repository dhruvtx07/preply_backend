const { formatDuration, buildHandler } = require('../middleware/rate-limiter');

describe('rate limiter 429 response', () => {
  it('formatDuration humanizes milliseconds', () => {
    expect(formatDuration(1000)).toBe('1 second');
    expect(formatDuration(42_000)).toBe('42 seconds');
    expect(formatDuration(60_000)).toBe('1 minute');
    expect(formatDuration(125_000)).toBe('2 minutes 5 seconds');
    expect(formatDuration(900_000)).toBe('15 minutes');
  });

  it('buildHandler sets Retry-After and phrases the real remaining time', () => {
    const handler = buildHandler(15 * 60 * 1000, 'Too many attempts.');

    const res = {
      headers: {},
      set(name, value) { this.headers[name.toLowerCase()] = value; return this; },
      status() { return this; },
      json(body) { this.body = body; return this; },
    };
    const req = {
      method: 'POST',
      originalUrl: '/api/v1/auth/login',
      rateLimit: { resetTime: new Date(Date.now() + 125_000) },
    };

    handler(req, res, () => {}, { statusCode: 429 });

    expect(res.headers['retry-after']).toBe('125');
    expect(res.body.success).toBe(false);
    expect(res.body.message).toBe('Too many attempts. Try again in 2 minutes 5 seconds.');
    expect(res.body.error.code).toBe('TOO_MANY_REQUESTS');
    expect(res.body.error.message).toBe(res.body.message);
    expect(res.body.meta.timestamp).toBeTruthy();
  });

  it('buildHandler falls back to the full window when the store has no resetTime', () => {
    const handler = buildHandler(60_000, 'Too many requests.');

    const res = {
      headers: {},
      set(name, value) { this.headers[name.toLowerCase()] = value; return this; },
      status() { return this; },
      json(body) { this.body = body; return this; },
    };

    handler({ method: 'GET', originalUrl: '/x' }, res, () => {}, { statusCode: 429 });

    expect(res.headers['retry-after']).toBe('60');
    expect(res.body.message).toBe('Too many requests. Try again in 1 minute.');
  });
});
