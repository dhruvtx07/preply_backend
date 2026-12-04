const { config } = require('../config/env');

/**
 * Period identity for quota counters.
 *
 * Timestamps are always stored in UTC (see config/database.js). Daily and
 * monthly identities are calendar dates in USAGE_TIMEZONE, so every
 * application instance computes the same boundary regardless of its host
 * timezone. Lifetime counters use one fixed epoch start.
 */
const PERIODS = Object.freeze({
  DAILY: 'daily',
  MONTHLY: 'monthly',
  LIFETIME: 'lifetime',
});

const PERIOD_ORDER = [PERIODS.DAILY, PERIODS.MONTHLY, PERIODS.LIFETIME];
const LIFETIME_PERIOD_START = '1970-01-01';

const PERIOD_MODES = Object.freeze({
  CALENDAR: 'calendar',
  ANCHORED: 'anchored',
});

const DAY_MS = 24 * 60 * 60 * 1000;

/** Adds whole UTC months to a date, clamping the day (31 Jan + 1 = 28/29 Feb). */
const shiftMonths = (date, months) => {
  const target = new Date(date.getTime());
  const day = target.getUTCDate();
  target.setUTCDate(1);
  target.setUTCMonth(target.getUTCMonth() + months);
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(day, lastDay));
  return target;
};

const pad = (value, length = 2) => String(value).padStart(length, '0');

const partsInTimeZone = (date, timeZone = config.usage.timezone) => {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });

  return formatter.formatToParts(date)
    .filter((part) => part.type !== 'literal')
    .reduce((out, part) => ({ ...out, [part.type]: Number(part.value) }), {});
};

const localDateString = (date, timeZone = config.usage.timezone) => {
  const parts = partsInTimeZone(date, timeZone);
  return `${parts.year}-${pad(parts.month)}-${pad(parts.day)}`;
};

const localMonthStartString = (date, timeZone = config.usage.timezone) => {
  const parts = partsInTimeZone(date, timeZone);
  return `${parts.year}-${pad(parts.month)}-01`;
};

/**
 * Converts a wall-clock time in `timeZone` to a UTC Date. The two-pass
 * adjustment also handles zones with fractional offsets. For the configured
 * quota zone (and any zone without midnight DST transitions) this is exact.
 */
const zonedTimeToUtc = ({ year, month, day, hour = 0, minute = 0, second = 0 }, timeZone = config.usage.timezone) => {
  const target = Date.UTC(year, month - 1, day, hour, minute, second, 0);
  let guess = target;

  for (let i = 0; i < 3; i += 1) {
    const parts = partsInTimeZone(new Date(guess), timeZone);
    const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second, 0);
    const delta = target - asUtc;
    if (delta === 0) break;
    guess += delta;
  }

  return new Date(guess);
};

const periodStartFor = (period, date = new Date(), timeZone = config.usage.timezone) => {
  if (period === PERIODS.DAILY) return localDateString(date, timeZone);
  if (period === PERIODS.MONTHLY) return localMonthStartString(date, timeZone);
  if (period === PERIODS.LIFETIME) return LIFETIME_PERIOD_START;
  throw new Error(`Unknown usage period: ${period}`);
};

const nextResetFor = (period, date = new Date(), timeZone = config.usage.timezone) => {
  const parts = partsInTimeZone(date, timeZone);

  if (period === PERIODS.DAILY) {
    return zonedTimeToUtc(
      { year: parts.year, month: parts.month, day: parts.day + 1 },
      timeZone,
    );
  }

  if (period === PERIODS.MONTHLY) {
    return zonedTimeToUtc(
      { year: parts.year, month: parts.month + 1, day: 1 },
      timeZone,
    );
  }

  return null; // lifetime never resets
};

/** One counter identity: where it starts and when (if ever) it resets. */
const getPeriodMeta = (period, now = new Date(), timeZone = config.usage.timezone) => ({
  period,
  periodStart: periodStartFor(period, now, timeZone),
  resetsAt: nextResetFor(period, now, timeZone),
});

const getPeriodMetas = (periods, now = new Date(), timeZone = config.usage.timezone) =>
  periods
    .filter((period) => PERIOD_ORDER.includes(period))
    .sort((a, b) => PERIOD_ORDER.indexOf(a) - PERIOD_ORDER.indexOf(b))
    .map((period) => getPeriodMeta(period, now, timeZone));

/**
 * Subscription terms use UTC calendar months/years and clamp the day so
 * 31 Jan + 1 month = 28/29 Feb instead of spilling into March.
 */
const addBillingInterval = (from, interval) => {
  const date = new Date(from);
  if (interval === 'lifetime') return null;
  if (interval === 'month') return shiftMonths(date, 1);
  if (interval === 'year') return shiftMonths(date, 12);
  return null;
};

/**
 * Current window start for anchored (first-use) quotas.
 *
 * A window keeps a fixed cadence from the original anchor: a user who stays
 * away for five days does not drift their reset time forward. Windows are
 * whole intervals after the anchor, so the 3rd window of a daily quota always
 * starts exactly 48h after the first request.
 */
const advancePeriodStart = (period, anchor, now = new Date()) => {
  if (period === PERIODS.LIFETIME) return new Date(anchor.getTime());

  if (period === PERIODS.DAILY) {
    const elapsed = now.getTime() - anchor.getTime();
    if (elapsed < 0) return new Date(anchor.getTime());
    return new Date(anchor.getTime() + Math.floor(elapsed / DAY_MS) * DAY_MS);
  }

  if (period === PERIODS.MONTHLY) {
    if (now < anchor) return new Date(anchor.getTime());

    let months = (now.getUTCFullYear() - anchor.getUTCFullYear()) * 12
      + (now.getUTCMonth() - anchor.getUTCMonth());
    let start = shiftMonths(anchor, months);

    // Calendar months are uneven, so nudge the guess until it brackets `now`.
    while (start > now) {
      months -= 1;
      start = shiftMonths(anchor, months);
    }
    for (;;) {
      const next = shiftMonths(anchor, months + 1);
      if (next > now) break;
      months += 1;
      start = next;
    }
    return start;
  }

  throw new Error(`Unknown usage period: ${period}`);
};

/** Exclusive end of the window that starts at `start`; lifetime never ends. */
const periodEndFor = (period, start) => {
  if (!start) return null;
  if (period === PERIODS.DAILY) return new Date(start.getTime() + DAY_MS);
  if (period === PERIODS.MONTHLY) return shiftMonths(start, 1);
  return null;
};

/** Anchored counterpart of getPeriodMeta: identity comes from a stored anchor. */
const getAnchoredPeriodMeta = (period, anchor, now = new Date()) => {
  if (period === PERIODS.LIFETIME) return getPeriodMeta(period, now);
  const start = advancePeriodStart(period, anchor, now);
  return { period, periodStart: start.toISOString(), resetsAt: periodEndFor(period, start) };
};

module.exports = {
  PERIODS,
  PERIOD_ORDER,
  PERIOD_MODES,
  LIFETIME_PERIOD_START,
  DAY_MS,
  localDateString,
  localMonthStartString,
  zonedTimeToUtc,
  periodStartFor,
  nextResetFor,
  getPeriodMeta,
  getPeriodMetas,
  shiftMonths,
  advancePeriodStart,
  periodEndFor,
  getAnchoredPeriodMeta,
  addBillingInterval,
};
