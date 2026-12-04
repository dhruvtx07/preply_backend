const { calculateCooldown, validateSettings } = require('../services/throttle.service');

describe('progressive cooldown calculation', () => {
  const free = { baseDelaySeconds: 60, multiplier: 2, maxDelaySeconds: 960 };

  it('follows the FREE ladder: 60, 120, 240, 480, 960', () => {
    expect([1, 2, 3, 4, 5].map((streak) => calculateCooldown({ ...free, streak })))
      .toEqual([60, 120, 240, 480, 960]);
  });

  it('caps at max_delay_seconds for every later streak', () => {
    expect([6, 7, 10, 100].map((streak) => calculateCooldown({ ...free, streak })))
      .toEqual([960, 960, 960, 960]);
  });

  it('uses the configured multiplier rather than hardcoded values', () => {
    expect(calculateCooldown({
      baseDelaySeconds: 30,
      multiplier: 3,
      maxDelaySeconds: 500,
      streak: 3,
    })).toBe(270);

    expect(calculateCooldown({
      baseDelaySeconds: 10,
      multiplier: 1.5,
      maxDelaySeconds: 100,
      streak: 4,
    })).toBe(34); // 10 * 1.5^3 = 33.75 → ceil 34
  });

  it('treats a streak below one as the first successful request', () => {
    expect(calculateCooldown({ ...free, streak: 0 })).toBe(60);
    expect(calculateCooldown({ ...free, streak: -5 })).toBe(60);
  });

  it('rejects invalid configuration values instead of silently shortening a cooldown', () => {
    const invalidRows = [
      { baseDelaySeconds: 0, multiplier: 2, maxDelaySeconds: 960 },
      { baseDelaySeconds: 60, multiplier: 2, maxDelaySeconds: 10 },
      { baseDelaySeconds: 60, multiplier: 0.5, maxDelaySeconds: 960 },
    ];

    for (const row of invalidRows) {
      let error;
      try {
        validateSettings({
          enabled: true,
          strategy: 'progressive',
          resetPolicy: 'idle',
          resetAfterSeconds: 3600,
          ...row,
        });
      } catch (caught) {
        error = caught;
      }
      expect(error).toMatchObject({ code: 'THROTTLE_CONFIG_INVALID' });
    }
  });

  it('does not validate cooldown values for a disabled row', () => {
    expect(validateSettings({
      enabled: false,
      strategy: 'progressive',
      resetPolicy: 'idle',
      baseDelaySeconds: 0,
      multiplier: 0,
      maxDelaySeconds: 0,
      resetAfterSeconds: 0,
    }).enabled).toBe(false);
  });
});
