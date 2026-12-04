const request = require('supertest');
const { createApp } = require('../app');
const { get, assertSuccess, assertError } = require('./helpers/api');

const app = createApp();

describe('GET /health (server liveness)', () => {
  it('returns 200 with server status — no DB touch', async () => {
    const res = await request(app).get('/health');

    assertSuccess(res);
    expect(res.body.message).toBe('Server is up');
    expect(res.body.data.status).toBe('up');
    expect(res.body.data.service).toBe('auth-service-backend');
    expect(res.body.data.version).toBeTruthy();
    expect(res.body.data.env).toBe('test');
    expect(res.body.data.uptimeSeconds).toBeGreaterThanOrEqual(0);
  });

  it('same response under /api/v1/health', async () => {
    const res = await request(app).get('/api/v1/health');

    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('up');
  });
});

describe('GET /health/db (database connectivity)', () => {
  it('reports connected:true with latency when the DB is reachable', async () => {
    // test suite runs against the real MariaDB (see tests/setup/global-setup.js)
    const res = await request(app).get('/health/db');

    assertSuccess(res);
    expect(res.body.message).toBe('Database is connected');
    expect(res.body.data.status).toBe('up');
    expect(res.body.data.connected).toBe(true);
    expect(res.body.data.database).toBeTruthy();
    expect(res.body.data.host).toBeTruthy();
    expect(res.body.data.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it('same response under /api/v1/health/db', async () => {
    const res = await request(app).get('/api/v1/health/db');

    expect(res.status).toBe(200);
    expect(res.body.data.connected).toBe(true);
  });

  it('answers 503 + connected:false via the central error handler when the DB is unreachable', async () => {
    const { sequelize } = require('../config/database');
    const authenticate = jest.spyOn(sequelize, 'authenticate')
      .mockRejectedValue(new Error('ECONNREFUSED 127.0.0.1:3307'));

    try {
      const res = await request(app).get('/health/db');

      assertError(res, 503, 'DB_UNAVAILABLE');
      expect(res.body.message).toBe('Database is not reachable');
      // probe info now rides in error.details (standard error envelope)
      expect(res.body.error.details.status).toBe('down');
      expect(res.body.error.details.connected).toBe(false);
      expect(res.body.error.details.error).toContain('ECONNREFUSED');
      expect(res.body.error.details.latencyMs).toBeGreaterThanOrEqual(0);
    } finally {
      authenticate.mockRestore();
    }
  });

  it('both health endpoints are public (no auth cookies required)', async () => {
    for (const path of ['/health', '/health/db']) {
      // eslint-disable-next-line no-await-in-loop
      const res = await request(app).get(path);
      expect(res.status).not.toBe(401);
    }
    assertSuccess(await get('/health'));
  });

  it('unknown health sub-route → standard 404 envelope', async () => {
    const res = await request(app).get('/health/nope');
    assertError(res, 404, 'ROUTE_NOT_FOUND');
  });
});
