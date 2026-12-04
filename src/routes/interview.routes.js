const { Router } = require('express');
const interviewController = require('../controllers/interview.controller');
const { validate, validateParams } = require('../utils/validate');
const { requireAuth, requireActiveUser } = require('../middleware/auth');
const { usageLimiter } = require('../middleware/rate-limiter');
const upload = require('../middlewares/file.middleware');

const buildInterviewRoutes = () => {
  const router = Router();

  // Long-lived SSE ping stream is authenticated & active-user gated without
  // consuming the per-minute API rate limit on reconnects.
  router.get('/events', requireAuth, requireActiveUser, interviewController.events);

  // Every interview endpoint is a personal, authenticated action on the
  // caller's own quota — same guard stack as /usage and /subscriptions.
  router.use(usageLimiter, requireAuth, requireActiveUser);

  router.get('/', interviewController.list);
  router.get('/pending', interviewController.pending);
  router.get('/report/:interviewId', validateParams('interviewIdParam'), interviewController.detail);
  router.post('/report/:interviewId/seen', validateParams('interviewIdParam'), interviewController.markSeen);
  router.post('/report/:interviewId/cancel', validateParams('interviewIdParam'), interviewController.cancel);
  // Multer parses multipart/form-data into req.file + text fields before
  // zod validation runs on req.body.
  router.post('/', upload.single('resume'), validate('interviewGenerate'), interviewController.generate);
  router.post('/resume/pdf/:interviewId', validateParams('interviewIdParam'), interviewController.resumePdf);

  return router;
};

module.exports = { buildInterviewRoutes };
