const { badRequest } = require('./error');

const FEATURE_PATTERN = /^[a-z][a-z0-9_]{1,63}$/;

/** Normalises a feature name and rejects anything outside the shared pattern. */
const normalizeFeature = (feature) => {
  const normalized = String(feature || '').trim().toLowerCase();
  if (!FEATURE_PATTERN.test(normalized)) {
    throw badRequest('A valid feature name is required.', { field: 'feature' });
  }
  return normalized;
};

module.exports = { FEATURE_PATTERN, normalizeFeature };
