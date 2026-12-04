const { UsageLog } = require('../models');
const { config } = require('../config/env');
const userModel = require('../models/user.model');
const interviewReportModel = require('../models/interview-report.model');
const usageService = require('./usage.service');
const throttleService = require('./throttle.service');
const aiService = require('./ai.service');
const interviewEvents = require('./interview-events.service');
const aiInteractionLog = require('../models/ai-interaction-log.model');
const { badRequest, notFound, tooManyRequests, usageLimitExceeded } = require('../utils/error');
const { logger } = require('../utils/logger');

/**
 * Interview feature — the first real product feature riding the plans/usage/
 * throttle platform. Report generation is a billable `ai_request`; resume
 * PDF export is a billable `file_export`.
 *
 * Both follow the documented long-running-operation pattern
 * (docs/PROGRESSIVE_THROTTLING.md §7):
 *   1. Reservation/preflight — throttleService.assertAvailable fails fast.
 *   2. Execute the external AI work — no DB transaction or lock held.
 *   3. Finalize — usageService.consumeUsage re-checks quota atomically,
 *      charges, and advances the cooldown streak.
 *
 * Report generation supports both synchronous (201) and persistent async
 * background execution (202 + SSE `report_update` pings) as well as
 * idempotency at the domain level:
 *   - A replayed request key returns the ORIGINAL report without re-running
 *     the AI or creating a duplicate row.
 *   - A quota rejection at finalize deletes the just-created row (sync) or
 *     marks the background job failed with USAGE_LIMIT_EXCEEDED (async).
 */
const REPORT_FEATURE = 'ai_request';
const PDF_FEATURE = 'file_export';
const MAX_CONCURRENT_JOBS = 3;

// In-memory registry of active background jobs on this Node process so
// cancellations, duplicate requestKeys, and test shutdowns are coordinated.
const activeJobs = new Map(); // reportId -> { userId, requestKey, controller, promise }
const inFlightByRequestKey = new Map(); // `${userId}|${requestKey}` -> reportId

const derivePlaceholderTitle = (jobDescription) => {
  const firstLine = String(jobDescription || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean) || '';
  if (!firstLine) return 'Interview prep session';
  return firstLine.length > 96 ? `${firstLine.slice(0, 93).trimEnd()}…` : firstLine;
};

const toEventSummary = (report) => ({
  id: Number(report.id),
  title: report.title,
  status: report.status,
  stage: report.stage ?? null,
  matchScore: report.matchScore ?? null,
  errorCode: report.errorCode ?? null,
  errorMessage: report.errorMessage ?? null,
  startedAt: report.startedAt ?? null,
  completedAt: report.completedAt ?? null,
  seenAt: report.seenAt ?? null,
  createdAt: report.createdAt,
});

const emitReportUpdate = (userId, report) => {
  interviewEvents.emitToUser(userId, 'report_update', {
    interviewReport: toEventSummary(report),
  });
};

const findReplayedReport = async (userId, requestKey) => {
  if (!requestKey) return null;
  const inFlightId = inFlightByRequestKey.get(`${userId}|${requestKey}`);
  if (inFlightId) {
    const running = await interviewReportModel.findByIdForUser(inFlightId, userId);
    if (running) return interviewReportModel.serializeReport(running);
  }
  const existing = await UsageLog.findOne({ where: { userId, requestKey } });
  const originalId = existing?.metadata?.interviewReportId;
  if (!originalId) return null;
  const original = await interviewReportModel.findByIdForUser(originalId, userId);
  return original ? interviewReportModel.serializeReport(original) : null;
};

const assertQuotaForEnqueue = async ({ userId, activeCount, now }) => {
  const availability = await usageService.checkAvailability(userId, REPORT_FEATURE, 1, { now });
  if (!availability.available) {
    const exhausted = availability.exhausted.map((period) => {
      const entry = availability.periods[period];
      return `${period} limit (${entry.used}/${entry.limit})`;
    }).join(', ');
    throw usageLimitExceeded(`Usage limit reached for ${REPORT_FEATURE}: ${exhausted}.`, {
      feature: REPORT_FEATURE,
      plan: availability.plan,
      exhausted: availability.exhausted,
    });
  }

  // Prevent a user with e.g. 1 remaining credit from queueing multiple concurrent jobs.
  const minRemaining = Object.values(availability.periods)
    .filter((entry) => !entry.unlimited && entry.remaining !== null)
    .reduce((min, entry) => Math.min(min, entry.remaining), Infinity);
  if (activeCount >= minRemaining) {
    throw usageLimitExceeded(
      'Your remaining AI request quota is already reserved by an in-progress prep session.',
      { feature: REPORT_FEATURE, plan: availability.plan, activeCount },
    );
  }
};

const createInterviewReport = async ({
  userId,
  jobDescription,
  selfDescription,
  resumeText,
  requestKey,
  now = new Date(),
}) => {
  if (!jobDescription) throw badRequest('A job description is required.', { field: 'jobDescription' });
  if (!resumeText && !selfDescription) {
    throw badRequest('Either a resume or a self description is required.', { field: 'selfDescription' });
  }

  // Sequential replay: the original outcome already exists — return it and
  // never touch the AI or the quota again.
  const replayedReport = await findReplayedReport(userId, requestKey);
  if (replayedReport) return replayedReport;

  const byokKey = config.byok.enabled ? await userModel.getDecryptedAiKey(userId) : null;

  if (byokKey) {
    // BYOK: user's own Gemini API key runs generation without consuming plan quota.
    const created = await interviewReportModel.createForUser(await aiOperation({
      userId, jobDescription, selfDescription, resumeText, apiKey: byokKey,
    }));
    return interviewReportModel.serializeReport(created);
  }

  // 1. Preflight: fail fast when a progressive cooldown is active.
  await throttleService.assertAvailable({ userId, feature: REPORT_FEATURE, now });

  // 2. Execute the billable AI operation (no locks held across it).
  const created = await interviewReportModel.createForUser(await aiOperation({
    userId, jobDescription, selfDescription, resumeText,
  }));

  // 3. Finalize: the atomic quota charge + streak advance.
  try {
    const consumption = await usageService.consumeUsage({
      userId,
      feature: REPORT_FEATURE,
      quantity: 1,
      requestKey,
      now: new Date(),
      metadata: { kind: 'interview_report', interviewReportId: Number(created.id) },
    });

    if (consumption.replayed) {
      // Concurrent duplicate: this request lost the idempotency race —
      // drop its row and return the winner's report.
      await interviewReportModel.InterviewReport.destroy({ where: { id: created.id, userId } });
      const winner = consumption.log?.metadata?.interviewReportId
        ? await interviewReportModel.findByIdForUser(consumption.log.metadata.interviewReportId, userId)
        : null;
      return winner ? interviewReportModel.serializeReport(winner) : interviewReportModel.serializeReport(created);
    }

    return interviewReportModel.serializeReport(created);
  } catch (error) {
    // Quota rejection (or unexpected failure) at finalize → remove the
    // unpaid row so a blocked request leaves nothing behind.
    await interviewReportModel.InterviewReport.destroy({ where: { id: created.id, userId } })
      .catch((cleanupError) => logger.warn(`⚠️ orphan interview report cleanup failed: ${cleanupError.message}`));
    throw error;
  }
};

const aiOperation = async ({
  userId,
  jobDescription,
  selfDescription,
  resumeText,
  apiKey = null,
  onStage = null,
  signal = null,
  telemetry = null,
}) => {
  const report = await aiService.generateInterviewReport({
    resume: resumeText,
    selfDescription,
    jobDescription,
    apiKey,
    ...(onStage ? { onStage } : {}),
    ...(signal ? { signal } : {}),
    ...(telemetry ? { telemetry } : {}),
  });

  const now = new Date();
  return {
    userId,
    title: report.title,
    jobDescription,
    resume: resumeText || null,
    selfDescription: selfDescription || null,
    matchScore: report.matchScore,
    technicalQuestions: report.technicalQuestions,
    behavioralQuestions: report.behavioralQuestions,
    skillGaps: report.skillGaps,
    preparationPlan: report.preparationPlan,
    status: 'ready',
    stage: 'completed',
    startedAt: now,
    completedAt: now,
    seenAt: now,
  };
};

const updateJobStage = async (report, userId, nextStage) => {
  if (!nextStage || report.status !== 'processing' || report.stage === nextStage) return;
  const [updated] = await interviewReportModel.InterviewReport.update(
    { stage: nextStage },
    { where: { id: report.id, userId, status: 'processing' } },
  ).catch((err) => {
    logger.warn(`⚠️ stage update failed for report ${report.id}: ${err.message}`);
    return [0];
  });
  // A cancellation or terminal transition from another request may have won
  // while this stage was waiting in the serialized queue. Never emit stale
  // processing state in that case.
  if (!updated) return;
  report.stage = nextStage;
  emitReportUpdate(userId, report);
};

const markJobFailed = async (report, userId, { errorCode, errorMessage, seen = false }) => {
  const completedAt = new Date();
  const updates = {
    status: 'failed',
    stage: 'failed',
    errorCode: errorCode || 'AI_GENERATION_FAILED',
    errorMessage: String(errorMessage || 'Generation failed. Please try again.').slice(0, 500),
    completedAt,
    seenAt: seen ? completedAt : null,
  };
  await report.update(updates).catch((err) => {
    logger.warn(`⚠️ failed status update error for report ${report.id}: ${err.message}`);
  });
  emitReportUpdate(userId, report);
};

const runBackgroundReport = async ({
  reportRow,
  userId,
  jobDescription,
  selfDescription,
  resumeText,
  byokKey,
  requestKey,
  controller,
}) => {
  const reportId = Number(reportRow.id);
  // AI providers report stages through callbacks, which are not awaitable by
  // their caller. Serialize their side effects so an older stage can never
  // overwrite `saving` or a terminal update after it has been emitted.
  let stageWrite = Promise.resolve();
  const queueStage = (stage) => {
    stageWrite = stageWrite.then(() => updateJobStage(reportRow, userId, stage));
    return stageWrite;
  };
  try {
    await queueStage('analyzing');

    const generated = await aiOperation({
      userId,
      jobDescription,
      selfDescription,
      resumeText,
      apiKey: byokKey,
      signal: controller.signal,
      telemetry: { userId, interviewReportId: reportId },
      onStage: (stage) => {
        void queueStage(stage);
      },
    });

    await stageWrite;

    if (controller.signal.aborted) {
      await markJobFailed(reportRow, userId, {
        errorCode: 'CANCELED',
        errorMessage: 'Generation canceled.',
        seen: true,
      });
      return;
    }

    await queueStage('saving');

    if (!byokKey) {
      const consumption = await usageService.consumeUsage({
        userId,
        feature: REPORT_FEATURE,
        quantity: 1,
        requestKey,
        now: new Date(),
        metadata: { kind: 'interview_report', interviewReportId: reportId },
      });

      if (consumption.replayed) {
        await interviewReportModel.InterviewReport.destroy({ where: { id: reportId, userId } });
        const winner = consumption.log?.metadata?.interviewReportId
          ? await interviewReportModel.findByIdForUser(consumption.log.metadata.interviewReportId, userId)
          : null;
        if (winner) emitReportUpdate(userId, winner);
        return;
      }
    }

    const saveStartedAt = Date.now();
    await reportRow.update({
      title: generated.title,
      matchScore: generated.matchScore,
      technicalQuestions: generated.technicalQuestions,
      behavioralQuestions: generated.behavioralQuestions,
      skillGaps: generated.skillGaps,
      preparationPlan: generated.preparationPlan,
      status: 'ready',
      stage: 'completed',
      errorCode: null,
      errorMessage: null,
      completedAt: new Date(),
      seenAt: null,
    });
    void aiInteractionLog.write({ userId, interviewReportId: reportId, operation: 'interview_report', phase: 'database_save', status: 'success', durationMs: Date.now() - saveStartedAt });

    emitReportUpdate(userId, reportRow);
  } catch (error) {
    if (controller.signal.aborted || error?.name === 'AbortError' || error?.code === 'ABORT_ERR') {
      await markJobFailed(reportRow, userId, {
        errorCode: 'CANCELED',
        errorMessage: 'Generation canceled.',
        seen: true,
      });
      return;
    }
    logger.warn(`⚠️ Background interview report ${reportId} failed (${error?.code || 'ERR'}): ${error?.message}`);
    await markJobFailed(reportRow, userId, {
      errorCode: error?.code || 'AI_GENERATION_FAILED',
      errorMessage: error?.message || 'The AI generation service is temporarily unavailable. Please try again.',
      seen: false,
    });
  } finally {
    activeJobs.delete(reportId);
    if (requestKey && inFlightByRequestKey.get(`${userId}|${requestKey}`) === reportId) {
      inFlightByRequestKey.delete(`${userId}|${requestKey}`);
    }
  }
};

const enqueueInterviewReport = async ({
  userId,
  jobDescription,
  selfDescription,
  resumeText,
  requestKey,
  now = new Date(),
}) => {
  if (!jobDescription) throw badRequest('A job description is required.', { field: 'jobDescription' });
  if (!resumeText && !selfDescription) {
    throw badRequest('Either a resume or a self description is required.', { field: 'selfDescription' });
  }

  const replayedReport = await findReplayedReport(userId, requestKey);
  if (replayedReport) return { interviewReport: replayedReport, replayed: true };

  const activeCount = await interviewReportModel.countActiveForUser(userId);
  if (activeCount >= MAX_CONCURRENT_JOBS) {
    throw tooManyRequests(`You already have ${activeCount} prep plans generating. Please wait for one to finish.`);
  }

  const byokKey = config.byok.enabled ? await userModel.getDecryptedAiKey(userId) : null;
  if (!byokKey) {
    const preflightStartedAt = Date.now();
    try {
      await throttleService.assertAvailable({ userId, feature: REPORT_FEATURE, now });
      await assertQuotaForEnqueue({ userId, activeCount, now });
      void aiInteractionLog.write({ userId, operation: 'interview_report', phase: 'quota_preflight', status: 'success', durationMs: Date.now() - preflightStartedAt });
    } catch (error) {
      void aiInteractionLog.write({ userId, operation: 'interview_report', phase: 'quota_preflight', status: 'failed', durationMs: Date.now() - preflightStartedAt, errorPayload: { code: error.code, message: error.message } });
      throw error;
    }
  }

  const reportRow = await interviewReportModel.createForUser({
    userId,
    title: derivePlaceholderTitle(jobDescription),
    jobDescription,
    resume: resumeText || null,
    selfDescription: selfDescription || null,
    status: 'processing',
    stage: 'queued',
    startedAt: now,
    seenAt: null,
  });

  const reportId = Number(reportRow.id);
  const controller = new AbortController();
  if (requestKey) inFlightByRequestKey.set(`${userId}|${requestKey}`, reportId);

  const serialized = interviewReportModel.serializeReport(reportRow);
  emitReportUpdate(userId, reportRow);

  const promise = runBackgroundReport({
    reportRow,
    userId,
    jobDescription,
    selfDescription,
    resumeText,
    byokKey,
    requestKey,
    controller,
  });

  activeJobs.set(reportId, { userId, requestKey, controller, promise });
  return { interviewReport: serialized, replayed: false };
};

const getReportForUser = async (userId, reportId) => {
  const report = await interviewReportModel.findByIdForUser(reportId, userId);
  if (!report) throw notFound('Interview report not found');
  return interviewReportModel.serializeReport(report);
};

const listReportsForUser = async (userId, { cursor = null, limit } = {}) => {
  const { config: envConfig } = require('../config/env');
  const pageSize = limit ?? envConfig.interview.historyPageSize;
  const { rows, pagination } = await interviewReportModel.listForUser(userId, { cursor, limit: pageSize });
  return {
    interviewReports: rows.map(interviewReportModel.serializeReport),
    pagination,
  };
};

const listPendingAndUnseen = async (userId) => {
  const rows = await interviewReportModel.listPendingAndUnseenForUser(userId);
  const items = rows.map(interviewReportModel.serializeReport);
  const activeCount = items.filter((item) => item.status === 'queued' || item.status === 'processing').length;
  const unseenCount = items.filter((item) => (item.status === 'ready' || item.status === 'failed') && !item.seenAt).length;
  return {
    interviewReports: items,
    activeCount,
    unseenCount,
  };
};

const markReportSeen = async (userId, reportId) => {
  const report = await interviewReportModel.findByIdForUser(reportId, userId);
  if (!report) throw notFound('Interview report not found');
  const now = new Date();
  const updated = await interviewReportModel.markSeenForUser(reportId, userId, now);
  const seenAt = updated ? now : report.seenAt;
  if (updated) {
    interviewEvents.emitToUser(userId, 'report_seen', { id: Number(reportId), seenAt });
  }
  return { id: Number(reportId), seenAt };
};

const cancelInterviewReport = async (userId, reportId) => {
  const numericId = Number(reportId);
  const report = await interviewReportModel.findByIdForUser(numericId, userId);
  if (!report) throw notFound('Interview report not found');

  if (!interviewReportModel.ACTIVE_STATUSES.includes(report.status)) {
    throw badRequest('This interview report has already finished.');
  }

  const active = activeJobs.get(numericId);
  if (active && Number(active.userId) === Number(userId)) {
    active.controller.abort();
  }

  await markJobFailed(report, userId, {
    errorCode: 'CANCELED',
    errorMessage: 'Generation canceled.',
    seen: true,
  });

  return interviewReportModel.serializeReport(report);
};

const recoverStaleJobs = async () => {
  const [count] = await interviewReportModel.failStaleProcessingJobs();
  if (count > 0) {
    logger.warn(`⚠️ Marked ${count} interrupted interview report job(s) as failed after restart`);
  }
  return count;
};

const waitForActiveJobs = async () => {
  const pending = Array.from(activeJobs.values()).map((entry) => entry.promise);
  if (pending.length) await Promise.allSettled(pending);
};

const generateResumePdfForUser = async (userId, reportId, { requestKey, now = new Date() } = {}) => {
  // Ownership check happens before any billable work.
  const report = await interviewReportModel.findByIdForUser(reportId, userId);
  if (!report) throw notFound('Interview report not found');
  if (report.status && report.status !== 'ready') {
    throw badRequest('This interview report is not ready yet.');
  }
  // A report is immutable after completion, so its tailored resume is stable.
  // Return the durable artifact before any Gemini, Puppeteer, or quota work.
  if (report.resumePdf?.length) {
    return { buffer: Buffer.from(report.resumePdf), filename: `resume_${report.id}.pdf`, cached: true };
  }

  const cachePdf = async (buffer) => {
    const pdf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
    await report.update({ resumePdf: pdf, resumePdfCreatedAt: new Date() });
    return pdf;
  };
  const byokKey = config.byok.enabled ? await userModel.getDecryptedAiKey(userId) : null;

  if (byokKey) {
    const buffer = await aiService.generateResumePdf({
      resume: report.resume,
      selfDescription: report.selfDescription,
      jobDescription: report.jobDescription,
      apiKey: byokKey,
      telemetry: { userId, interviewReportId: Number(report.id) },
    });
    return { buffer: await cachePdf(buffer), filename: `resume_${report.id}.pdf`, cached: false };
  }

  // The first artifact is billable and cached. Every later download returns
  // above before reaching this operation, so it neither waits nor recharges.
  const { result } = await usageService.consumeAfterOperation({
    userId,
    feature: PDF_FEATURE,
    quantity: 1,
    requestKey,
    now,
    metadata: { kind: 'resume_pdf', interviewReportId: Number(report.id) },
    operation: () => aiService.generateResumePdf({
      resume: report.resume,
      selfDescription: report.selfDescription,
      jobDescription: report.jobDescription,
      telemetry: { userId, interviewReportId: Number(report.id) },
    }),
  });

  return { buffer: await cachePdf(result), filename: `resume_${report.id}.pdf`, cached: false };
};

module.exports = {
  REPORT_FEATURE,
  PDF_FEATURE,
  MAX_CONCURRENT_JOBS,
  createInterviewReport,
  enqueueInterviewReport,
  getReportForUser,
  listReportsForUser,
  listPendingAndUnseen,
  markReportSeen,
  cancelInterviewReport,
  recoverStaleJobs,
  waitForActiveJobs,
  generateResumePdfForUser,
};
