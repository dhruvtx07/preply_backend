const authService = require('../services/auth.service');
const tokenService = require('../services/token.service');
const userModel = require('../models/user.model');
const aiService = require('../services/ai.service');
const { config } = require('../config/env');
const { ok } = require('../utils/response');
const { asyncHandler } = require('../utils/async-handler');
const { badRequest, forbidden } = require('../utils/error');

const register = asyncHandler(async (req, res) => {
  const user = await authService.registerUser(req.body);
  return ok(req, res, { status: 201, message: 'Account created! Check your inbox to verify your email.', data: { user } });
});

const verifyEmail = asyncHandler(async (req, res) => {
  const { user, active } = await authService.completeEmailVerification(req.body.token, req, res);
  return ok(req, res, {
    message: active ? 'Email verified successfully. You are now logged in.' : 'Email verified successfully.',
    data: { user },
  });
});

const resendVerification = asyncHandler(async (req, res) => {
  const data = await authService.resendVerification(req.body.email);
  return ok(req, res, { message: 'If that email needs verification, a new link has been sent.', data });
});

const login = asyncHandler(async (req, res) => {
  const user = await authService.loginUser(req.body);
  await tokenService.issueSession(req, res, user);
  return ok(req, res, { message: 'Logged in successfully.', data: { user } });
});

const logout = asyncHandler(async (req, res) => {
  await tokenService.endSession(req, res);
  return ok(req, res, { message: 'Logged out successfully.' });
});

const refresh = asyncHandler(async (req, res) => {
  const user = await tokenService.rotateSession(req, res);
  return ok(req, res, { message: 'Session refreshed.', data: { user } });
});

const me = (req, res) => ok(req, res, { data: { user: req.profile.toPublic() } });

const assertByokEnabled = () => {
  if (!config.byok.enabled) {
    throw forbidden('BYOK_DISABLED', 'Bring-your-own-key is currently disabled.');
  }
};

const saveAiKey = asyncHandler(async (req, res) => {
  assertByokEnabled();
  const apiKey = typeof req.body?.apiKey === 'string' ? req.body.apiKey.trim() : '';
  if (apiKey.length < 20 || apiKey.length > 256) {
    throw badRequest('Please enter a valid Gemini API key.', { field: 'apiKey' });
  }
  // Verify before encrypting/persisting so users never discover a broken key
  // only after waiting for a full interview generation.
  await aiService.verifyByokKey(apiKey, { userId: req.profile.id });
  await userModel.updateAiKey(req.profile.id, apiKey);
  const updated = await userModel.findById(req.profile.id);
  return ok(req, res, { message: 'Gemini API key verified and saved.', data: { user: userModel.publicUser(updated) } });
});

const clearAiKey = asyncHandler(async (req, res) => {
  assertByokEnabled();
  await userModel.updateAiKey(req.profile.id, null);
  const updated = await userModel.findById(req.profile.id);
  return ok(req, res, { message: 'BYOK Gemini API key removed.', data: { user: userModel.publicUser(updated) } });
});

const forgotPassword = asyncHandler(async (req, res) => {
  const data = await authService.requestPasswordReset(req.body.email);
  return ok(req, res, { message: 'If an account exists for that email, a reset link has been sent.', data });
});

const resetPassword = asyncHandler(async (req, res) => {
  const user = await authService.resetPassword(req.body);
  return ok(req, res, { message: 'Password updated. You can now log in with your new password.', data: { user } });
});

module.exports = { register, verifyEmail, resendVerification, login, logout, refresh, me, saveAiKey, clearAiKey, forgotPassword, resetPassword };
