const interviewService = require('../services/interview.service');
const interviewEvents = require('../services/interview-events.service');
const { ok } = require('../utils/response');
const { asyncHandler } = require('../utils/async-handler');
const { badRequest } = require('../utils/error');
const { extractPdfText } = require('../utils/pdf');
const { meaningfulText } = require('../utils/validate');
const aiInteractionLog = require('../models/ai-interaction-log.model');

const userId = (req) => req.profile.id;

const wantsAsync = (req) => {
  const q = req.query?.async;
  const b = req.body?.async;
  return q === 'true' || q === '1' || b === true || b === 'true' || b === '1' || req.get('Prefer') === 'respond-async';
};

/**
 * POST /interview — generate a new interview report.
 * Billable: consumes `ai_request` (daily/monthly quota + progressive throttle).
 * The resume file is parsed before the billable operation so a corrupt PDF
 * fails without consuming quota.
 *
 * When `?async=true` (or `async=true` / `Prefer: respond-async`) is passed,
 * enqueues background generation and returns 202 Accepted immediately while
 * pushing stage & completion pings over GET /interview/events.
 */
const generate = asyncHandler(async (req, res) => {
  if (req.file && req.file.mimetype !== 'application/pdf') {
    throw badRequest('Only PDF resumes are supported.', { field: 'resume' });
  }
  let resumeText = null;
  if (req.file) {
    const startedAt = Date.now();
    try {
      resumeText = await extractPdfText(req.file.buffer);
      if (!meaningfulText(resumeText, { minCharacters: 20, minWords: 3 })) {
        throw badRequest('The uploaded resume does not contain enough readable text. Please upload a text-based PDF resume.', { field: 'resume' });
      }
      void aiInteractionLog.write({ userId: userId(req), operation: 'interview_report', phase: 'pdf_extract', status: 'success', durationMs: Date.now() - startedAt, requestPayload: { bytes: req.file.size }, responsePayload: { characters: resumeText.length } });
    } catch (error) {
      void aiInteractionLog.write({ userId: userId(req), operation: 'interview_report', phase: 'pdf_extract', status: 'failed', durationMs: Date.now() - startedAt, requestPayload: { bytes: req.file.size }, errorPayload: { code: error.code, message: error.message } });
      throw error;
    }
  }
  const requestKey = req.get('Idempotency-Key') || req.body.requestId;

  if (wantsAsync(req)) {
    const { interviewReport, replayed } = await interviewService.enqueueInterviewReport({
      userId: userId(req),
      jobDescription: req.body.jobDescription,
      selfDescription: req.body.selfDescription,
      resumeText,
      requestKey,
    });
    const isFinishedReplay = replayed && interviewReport.status === 'ready';
    return ok(req, res, {
      status: isFinishedReplay ? 200 : 202,
      message: isFinishedReplay ? 'Interview report retrieved.' : 'Interview report generation started.',
      data: { interviewReport },
    });
  }

  const interviewReport = await interviewService.createInterviewReport({
    userId: userId(req),
    jobDescription: req.body.jobDescription,
    selfDescription: req.body.selfDescription,
    resumeText,
    requestKey,
    metadata: { kind: 'interview_report', hasResume: Boolean(req.file) },
  });

  return ok(req, res, { status: 201, message: 'Interview report generated.', data: { interviewReport } });
});

/** GET /interview — cursor-paginated list of the authenticated user's reports. */
const list = asyncHandler(async (req, res) => {
  const cursor = typeof req.query.cursor === 'string' && req.query.cursor ? req.query.cursor : null;
  const limit = req.query.limit ? Number(req.query.limit) : undefined;
  const { interviewReports, pagination } = await interviewService.listReportsForUser(userId(req), { cursor, limit });
  return ok(req, res, { message: 'Interview reports retrieved.', data: { interviewReports, pagination } });
});

/** GET /interview/pending — active background jobs and unseen ready/failed updates. */
const pending = asyncHandler(async (req, res) => {
  const data = await interviewService.listPendingAndUnseen(userId(req));
  return ok(req, res, { message: 'Pending interview updates retrieved.', data });
});

/** GET /interview/events — SSE stream of background job stage & completion pings. */
const events = (req, res) => {
  // Authentication is checked before opening the stream. Keep the stream no
  // longer than the access token that authorized it so a stale connection
  // cannot continue receiving updates after that token expires.
  const expiresAt = Number(req.user?.exp) ? Number(req.user.exp) * 1000 : null;
  interviewEvents.subscribe(userId(req), req, res, { expiresAt });
};

/** GET /interview/report/:interviewId — one report, scoped to its owner. */
const detail = asyncHandler(async (req, res) => {
  const interviewReport = await interviewService.getReportForUser(userId(req), req.validatedParams.interviewId);
  return ok(req, res, { message: 'Interview report retrieved.', data: { interviewReport } });
});

/** POST /interview/report/:interviewId/seen — clears the unseen notification badge. */
const markSeen = asyncHandler(async (req, res) => {
  const result = await interviewService.markReportSeen(userId(req), req.validatedParams.interviewId);
  return ok(req, res, { message: 'Interview report marked as seen.', data: result });
});

/** POST /interview/report/:interviewId/cancel — cancels an in-progress background job. */
const cancel = asyncHandler(async (req, res) => {
  const interviewReport = await interviewService.cancelInterviewReport(userId(req), req.validatedParams.interviewId);
  return ok(req, res, { message: 'Interview report generation canceled.', data: { interviewReport } });
});

/**
 * POST /interview/resume/pdf/:interviewId — generate once, then return the
 * cached tailored resume PDF. First generation is billable. Raw response
 * — the frontend downloads it as a blob.
 */
const resumePdf = asyncHandler(async (req, res) => {
  const requestKey = req.get('Idempotency-Key') || undefined;
  const { buffer, filename } = await interviewService.generateResumePdfForUser(
    userId(req),
    req.validatedParams.interviewId,
    { requestKey },
  );

  const pdfBuffer = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  res.set({
    'Content-Type': 'application/pdf',
    'Content-Disposition': `attachment; filename="${filename}"`,
    'Content-Length': String(pdfBuffer.length),
  });
  return res.send(pdfBuffer);
});

module.exports = { generate, list, pending, events, detail, markSeen, cancel, resumePdf };
