const {
  periodStartFor,
  getPeriodMeta,
  addBillingInterval,
  advancePeriodStart,
  periodEndFor,
  getAnchoredPeriodMeta,
} = require('../utils/period');

describe('quota period boundaries (timezone-aware, no cron)', () => {
  it('daily boundary follows Asia/Kolkata, not the server timezone', () => {
    // 23:59:59 IST on 13 Nov 2026 = 18:29:59 UTC
    const beforeMidnight = new Date('2026-11-13T18:29:59.000Z');
    const afterMidnight = new Date('2026-11-13T18:30:00.000Z');

    expect(periodStartFor('daily', beforeMidnight, 'Asia/Kolkata')).toBe('2026-11-13');
    expect(periodStartFor('daily', afterMidnight, 'Asia/Kolkata')).toBe('2026-11-14');

    // Next local midnight is 18:30 UTC the same calendar day.
    expect(getPeriodMeta('daily', beforeMidnight, 'Asia/Kolkata').resetsAt.toISOString())
      .toBe('2026-11-13T18:30:00.000Z');
  });

  it('monthly identity is the first local calendar date', () => {
    const lastMoment = new Date('2026-11-30T18:29:59.000Z'); // 30 Nov 23:59:59 IST
    const nextMonth = new Date('2026-11-30T18:30:00.000Z'); // 1 Dec 00:00 IST

    expect(periodStartFor('monthly', lastMoment, 'Asia/Kolkata')).toBe('2026-11-01');
    expect(periodStartFor('monthly', nextMonth, 'Asia/Kolkata')).toBe('2026-12-01');
    expect(getPeriodMeta('monthly', lastMoment, 'Asia/Kolkata').resetsAt.toISOString())
      .toBe('2026-11-30T18:30:00.000Z');
  });

  it('lifetime never resets and has one stable identity', () => {
    const meta = getPeriodMeta('lifetime', new Date('2026-11-13T10:00:00.000Z'), 'Asia/Kolkata');
    expect(meta.periodStart).toBe('1970-01-01');
    expect(meta.resetsAt).toBeNull();
  });

  it('billing intervals clamp month-end correctly', () => {
    expect(addBillingInterval(new Date('2026-01-31T00:00:00.000Z'), 'month').toISOString())
      .toBe('2026-02-28T00:00:00.000Z');
    expect(addBillingInterval(new Date('2026-12-31T00:00:00.000Z'), 'year').toISOString())
      .toBe('2027-12-31T00:00:00.000Z');
    expect(addBillingInterval(new Date(), 'lifetime')).toBeNull();
  });
});

describe('anchored (first-use) quota windows', () => {
  const anchor = new Date('2026-11-13T18:20:00.000Z');

  it('starts the daily window at the first request and resets 24h later', () => {
    expect(advancePeriodStart('daily', anchor, new Date('2026-11-13T18:20:00.000Z')).toISOString())
      .toBe('2026-11-13T18:20:00.000Z');
    expect(advancePeriodStart('daily', anchor, new Date('2026-11-14T18:19:59.999Z')).toISOString())
      .toBe('2026-11-13T18:20:00.000Z');
    expect(advancePeriodStart('daily', anchor, new Date('2026-11-14T18:20:00.000Z')).toISOString())
      .toBe('2026-11-14T18:20:00.000Z');
    // Idle for days: the cadence does not drift to the return time.
    expect(advancePeriodStart('daily', anchor, new Date('2026-11-18T18:25:00.000Z')).toISOString())
      .toBe('2026-11-18T18:20:00.000Z');
  });

  it('does not reset at local midnight', () => {
    // 18:20 UTC = 23:50 IST; 00:10 IST is still inside the same window.
    const afterLocalMidnight = new Date('2026-11-13T18:40:00.000Z');
    expect(advancePeriodStart('daily', anchor, afterLocalMidnight).toISOString())
      .toBe(anchor.toISOString());
    expect(getAnchoredPeriodMeta('daily', anchor, afterLocalMidnight).resetsAt.toISOString())
      .toBe('2026-11-14T18:20:00.000Z');
  });

  it('keeps the monthly window on the anchored day-of-month', () => {
    const monthAnchor = new Date('2026-01-31T09:00:00.000Z');
    expect(advancePeriodStart('monthly', monthAnchor, new Date('2026-02-15T00:00:00.000Z')).toISOString())
      .toBe('2026-01-31T09:00:00.000Z');
    expect(advancePeriodStart('monthly', monthAnchor, new Date('2026-03-01T00:00:00.000Z')).toISOString())
      .toBe('2026-02-28T09:00:00.000Z');
    expect(advancePeriodStart('monthly', monthAnchor, new Date('2026-03-31T09:00:00.000Z')).toISOString())
      .toBe('2026-03-31T09:00:00.000Z');
  });

  it('exposes an exclusive window end and never ends a lifetime window', () => {
    expect(periodEndFor('daily', anchor).toISOString()).toBe('2026-11-14T18:20:00.000Z');
    expect(periodEndFor('monthly', anchor).toISOString()).toBe('2026-12-13T18:20:00.000Z');
    expect(periodEndFor('lifetime', anchor)).toBeNull();
    expect(getAnchoredPeriodMeta('lifetime', anchor, anchor).resetsAt).toBeNull();
  });
});
