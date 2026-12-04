const { GoogleGenAI } = require('@google/genai');
const puppeteer = require('puppeteer');
const { z } = require('zod');
const { zodToJsonSchema } = require('zod-to-json-schema');
const { config } = require('../config/env');
const { serviceUnavailable, badRequest } = require('../utils/error');
const { logger } = require('../utils/logger');
const aiInteractionLog = require('../models/ai-interaction-log.model');

/**
 * Ported from the standalone interview backend. Two billable AI operations:
 *   - generateInterviewReport → consumed as `ai_request`
 *   - generateResumePdf       → consumed as `file_export`
 * The client is created lazily so a missing API key never crashes boot —
 * the first generation attempt fails with a clear 503 instead.
 */
let cachedClient = null;
let pdfBrowserPromise = null;

const getClient = (apiKeyOverride = null) => {
  if (apiKeyOverride) return new GoogleGenAI({ apiKey: apiKeyOverride });
  if (!config.ai.googleGenAiApiKey) {
    throw serviceUnavailable('AI_NOT_CONFIGURED', 'AI generation is not configured (missing GOOGLE_GENAI_API_KEY).');
  }
  if (!cachedClient) cachedClient = new GoogleGenAI({ apiKey: config.ai.googleGenAiApiKey });
  return cachedClient;
};

/**
 * The API has no key-only health check. A tiny request verifies both the key
 * and access to the exact model this installation will use. Never log the key.
 */
const byokVerificationErrorMetadata = (error) => {
  const providerStatus = Number.isFinite(Number(error?.status)) ? Number(error.status) : null;
  if (providerStatus === 401 || providerStatus === 403) return { providerStatus, category: 'invalid_or_unauthorized' };
  if (providerStatus === 404) return { providerStatus, category: 'model_unavailable' };
  if (providerStatus === 429) return { providerStatus, category: 'rate_limited' };
  if (providerStatus && providerStatus >= 500) return { providerStatus, category: 'provider_unavailable' };
  if (error?.name === 'AbortError' || error?.code === 'ETIMEDOUT' || error?.code === 'ECONNABORTED') {
    return { providerStatus, category: 'timeout' };
  }
  return { providerStatus, category: 'unknown' };
};

const verifyByokKey = async (apiKey, { userId = null } = {}) => {
  const startedAt = Date.now();
  const requestPayload = { model: config.ai.model, keyProvided: Boolean(apiKey) };
  try {
    const client = new GoogleGenAI({ apiKey });
    await client.models.generateContent({
      model: config.ai.model,
      contents: 'Reply with OK only.',
      config: { maxOutputTokens: 2 },
    });
    await aiInteractionLog.write({
      userId,
      operation: 'byok_key_verification',
      phase: 'gemini_key_check',
      status: 'success',
      durationMs: Date.now() - startedAt,
      requestPayload,
      responsePayload: { verified: true },
    });
    return true;
  } catch (error) {
    const { providerStatus: status, category } = byokVerificationErrorMetadata(error);
    await aiInteractionLog.write({
      userId,
      operation: 'byok_key_verification',
      phase: 'gemini_key_check',
      status: 'failed',
      durationMs: Date.now() - startedAt,
      requestPayload,
      // Never store the API key, headers, or raw provider error text.
      errorPayload: { providerStatus: status, category },
    });
    if (status === 401 || status === 403) {
      throw badRequest('This Gemini API key is invalid, revoked, or is not authorized for this project.', { code: 'BYOK_KEY_INVALID' });
    }
    if (status === 404) {
      throw badRequest(`This Gemini API key cannot access the configured model (${config.ai.model}).`, { code: 'BYOK_MODEL_UNAVAILABLE' });
    }
    // Capacity errors do not prove the key is bad; do not save an unverified
    // key but make the retry guidance explicit to the user.
    throw serviceUnavailable('BYOK_KEY_VERIFICATION_INCONCLUSIVE', 'Gemini could not verify this key right now. Please try again shortly.');
  }
};

const interviewReportSchema = z.object({
  matchScore: z.number().describe('A score between 0 and 100 indicating how well the candidate\'s profile matches the job describe'),
  technicalQuestions: z.array(z.object({
    question: z.string().describe('The technical question can be asked in the interview'),
    intention: z.string().describe('The intention of interviewer behind asking this question'),
    answer: z.string().describe('How to answer this question, what points to cover, what approach to take etc.'),
  })).max(config.ai.technicalQuestionCount).describe('Technical questions that can be asked in the interview along with their intention and how to answer them'),
  behavioralQuestions: z.array(z.object({
    question: z.string().describe('The technical question can be asked in the interview'),
    intention: z.string().describe('The intention of interviewer behind asking this question'),
    answer: z.string().describe('How to answer this question, what points to cover, what approach to take etc.'),
  })).max(config.ai.behavioralQuestionCount).describe('Behavioral questions that can be asked in the interview along with their intention and how to answer them'),
  skillGaps: z.array(z.object({
    skill: z.string().describe('The skill which the candidate is lacking'),
    severity: z.enum(['low', 'medium', 'high']).describe('The severity of this skill gap, i.e. how important is this skill for the job and how much it can impact the candidate\'s chances'),
  })).max(config.ai.skillGapCount).describe('List of skill gaps in the candidate\'s profile along with their severity'),
  preparationPlan: z.array(z.object({
    day: z.number().describe('The day number in the preparation plan, starting from 1'),
    focus: z.string().describe('The main focus of this day in the preparation plan, e.g. data structures, system design, mock interviews etc.'),
    tasks: z.array(z.string()).max(config.ai.tasksPerDay).describe('List of tasks to be done on this day to follow in order to prepare for the interview effectively'),
  })).max(config.ai.preparationDayCount).describe('A day-wise preparation plan for the candidate to follow in order to prepare for the interview effectively'),
  title: z.string().describe('The title of the job for which the interview report is generated'),
});

// ── Resilience: Google occasionally spikes (429/5xx) or blips at the
// network level. A short retry ladder absorbs those without failing the
// user's request; genuine client faults (bad key, bad model) fail fast.
const TRANSIENT_STATUS = new Set([408, 429, 500, 502, 503, 504]);
const CLIENT_FAULT_STATUS = new Set([400, 401, 403]);
const RETRY_DELAYS_MS = [1000, 3000];

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

const isAbortError = (error) =>
  error?.name === 'AbortError' || error?.code === 'ABORT_ERR';

const createAbortError = () => {
  const err = new Error('AI generation aborted');
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  return err;
};

const isTransientAiError = (error) => {
  if (isAbortError(error)) return false;
  const status = error?.status;
  if (typeof status === 'number') return TRANSIENT_STATUS.has(status);
  // No HTTP status at all → network/socket-level failure → worth a retry.
  return true;
};

const REPORT_STAGE_MATCHERS = [
  { key: '"technicalQuestions"', stage: 'technical' },
  { key: '"behavioralQuestions"', stage: 'behavioral' },
  { key: '"skillGaps"', stage: 'gaps' },
  { key: '"preparationPlan"', stage: 'plan' },
];

const generateContentJson = async (
  prompt,
  schema,
  { apiKey = null, onStage = null, stageMatchers = null, signal = null, telemetry = {} } = {},
) => {
  const client = getClient(apiKey); // missing key → 503 AI_NOT_CONFIGURED, fails fast before any retry

  let lastError;
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
    if (signal?.aborted) throw createAbortError();
    if (attempt > 0) {
      const delay = RETRY_DELAYS_MS[attempt - 1];
      logger.warn(`🔁 AI call failed (attempt ${attempt}/${RETRY_DELAYS_MS.length + 1}), retrying in ${delay}ms: ${lastError?.message || lastError}`);
      await sleep(delay);
      if (signal?.aborted) throw createAbortError();
    }
    const startedAt = Date.now();
    try {
      const requestConfig = {
        responseMimeType: 'application/json',
        responseSchema: zodToJsonSchema(schema),
        ...(signal ? { abortSignal: signal } : {}),
      };

      const canStream = typeof onStage === 'function'
        && typeof client.models.generateContentStream === 'function';

      if (canStream) {
        const stream = await client.models.generateContentStream({
          model: config.ai.model,
          contents: prompt,
          config: requestConfig,
        });
        let rawText = '';
        let matcherIdx = 0;
        for await (const chunk of stream) {
          if (signal?.aborted) throw createAbortError();
          const piece = chunk?.text || '';
          if (!piece) continue;
          rawText += piece;
          if (Array.isArray(stageMatchers)) {
            while (matcherIdx < stageMatchers.length && rawText.includes(stageMatchers[matcherIdx].key)) {
              onStage(stageMatchers[matcherIdx].stage);
              matcherIdx += 1;
            }
          }
        }
        const parsed = JSON.parse(rawText);
        void aiInteractionLog.write({
          ...telemetry, operation: telemetry.operation || 'interview_report', phase: 'gemini', attempt: attempt + 1,
          status: 'success', durationMs: Date.now() - startedAt,
          requestPayload: { model: config.ai.model, prompt }, responsePayload: parsed,
        });
        return parsed;
      }

      const response = await client.models.generateContent({
        model: config.ai.model,
        contents: prompt,
        config: requestConfig,
      });
      const parsed = JSON.parse(response.text); // malformed JSON is retried too — a fresh sample often parses
      void aiInteractionLog.write({
        ...telemetry, operation: telemetry.operation || 'interview_report', phase: 'gemini', attempt: attempt + 1,
        status: 'success', durationMs: Date.now() - startedAt,
        requestPayload: { model: config.ai.model, prompt }, responsePayload: parsed,
      });
      return parsed;
    } catch (error) {
      void aiInteractionLog.write({
        ...telemetry, operation: telemetry.operation || 'interview_report', phase: 'gemini', attempt: attempt + 1,
        status: isAbortError(error) ? 'canceled' : 'failed', durationMs: Date.now() - startedAt,
        requestPayload: { model: config.ai.model, prompt },
        errorPayload: { name: error?.name, code: error?.code, status: error?.status, message: error?.message },
      });
      if (isAbortError(error) || signal?.aborted) throw createAbortError();
      lastError = error;
      const status = typeof error?.status === 'number' ? error.status : null;
      if (status && CLIENT_FAULT_STATUS.has(status)) {
        // Config/model problem — retrying can never help, say so clearly.
        logger.error(`💥 AI request rejected (${status}) — check GOOGLE_GENAI_API_KEY / GEMINI_MODEL: ${error.message}`);
        throw serviceUnavailable('AI_NOT_CONFIGURED', 'The AI request was rejected. Check the GOOGLE_GENAI_API_KEY configuration.');
      }
      if (!isTransientAiError(error)) break;
    }
  }

  logger.error(`💥 AI generation failed after ${RETRY_DELAYS_MS.length + 1} attempts: ${lastError?.stack || lastError}`);
  // External I/O failure → 503, never a 500 with a provider stack dump.
  throw serviceUnavailable('AI_GENERATION_FAILED', 'The AI generation service is temporarily unavailable. Please try again in a moment.');
};

const generateInterviewReport = ({
  resume,
  selfDescription,
  jobDescription,
  apiKey = null,
  onStage = null,
  signal = null,
  telemetry = {},
}) => {
  const trim = (value, limit) => String(value || '').slice(0, limit);
  const prompt = `Create a concise interview-prep report as JSON. Return at most ${config.ai.technicalQuestionCount} technical questions, ${config.ai.behavioralQuestionCount} behavioral questions, ${config.ai.skillGapCount} skill gaps, and a ${config.ai.preparationDayCount}-day plan with at most ${config.ai.tasksPerDay} tasks per day. Keep answers practical and concise.
Resume:\n${trim(resume, config.ai.maxResumeChars)}
Candidate summary:\n${trim(selfDescription, config.ai.maxSelfDescriptionChars)}
Job description:\n${trim(jobDescription, config.ai.maxJobDescriptionChars)}`;
  return generateContentJson(prompt, interviewReportSchema, {
    apiKey,
    onStage,
    stageMatchers: REPORT_STAGE_MATCHERS,
    signal,
    telemetry: { ...telemetry, operation: 'interview_report' },
  });
};

const getPdfBrowser = async () => {
  if (!pdfBrowserPromise) {
    pdfBrowserPromise = puppeteer.launch({ headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox'] });
    pdfBrowserPromise.then((browser) => browser.on('disconnected', () => { pdfBrowserPromise = null; })).catch(() => { pdfBrowserPromise = null; });
  }
  return pdfBrowserPromise;
};

const generatePdfFromHtml = async (htmlContent) => {
  if (typeof htmlContent !== 'string' || !htmlContent.trim()) {
    throw serviceUnavailable('AI_GENERATION_FAILED', 'Failed to generate resume content. Please try again.');
  }
  const browser = await getPdfBrowser();
  let page;
  try {
    page = await browser.newPage();
    await page.setContent(htmlContent, { waitUntil: 'domcontentloaded', timeout: 30000 });
    const pdfBytes = await page.pdf({
      format: 'A4',
      printBackground: true,
      margin: { top: '20mm', bottom: '20mm', left: '15mm', right: '15mm' },
    });
    // Puppeteer v24+ returns a Uint8Array; Express res.send serializes non-Buffer
    // typed arrays as JSON objects ({"0":37,"1":80,...}), corrupting the PDF.
    return Buffer.from(pdfBytes);
  } finally {
    await page?.close().catch(() => {});
  }
};

const generateResumePdf = async ({ resume, selfDescription, jobDescription, apiKey = null, telemetry = {} }) => {
  const resumePdfSchema = z.object({
    html: z.string().describe('The HTML content of the resume which can be converted to PDF using any library like puppeteer'),
  });

  const prompt = `Generate resume for a candidate with the following details:
                      Resume: ${resume}
                      Self Description: ${selfDescription}
                      Job Description: ${jobDescription}

                      the response should be a JSON object with a single field "html" which contains the HTML content of the resume which can be converted to PDF using any library like puppeteer.
                      The resume should be tailored for the given job description and should highlight the candidate's strengths and relevant experience. The HTML content should be well-formatted and structured, making it easy to read and visually appealing.
                      The content of resume should be not sound like it's generated by AI and should be as close as possible to a real human-written resume.
                      you can highlight the content using some colors or different font styles but the overall design should be simple and professional.
                      The content should be ATS friendly, i.e. it should be easily parsable by ATS systems without losing important information.
                      The resume should not be so lengthy, it should ideally be 1-2 pages long when converted to PDF. Focus on quality rather than quantity and make sure to include all the relevant information that can increase the candidate's chances of getting an interview call for the given job description.
                  `;

  const jsonContent = await generateContentJson(prompt, resumePdfSchema, { apiKey, telemetry: { ...telemetry, operation: 'resume_pdf' } });
  const startedAt = Date.now();
  try {
    const pdf = await generatePdfFromHtml(jsonContent.html);
    void aiInteractionLog.write({ ...telemetry, operation: 'resume_pdf', phase: 'pdf_render', status: 'success', durationMs: Date.now() - startedAt, responsePayload: { bytes: pdf.length } });
    return pdf;
  } catch (error) {
    void aiInteractionLog.write({ ...telemetry, operation: 'resume_pdf', phase: 'pdf_render', status: 'failed', durationMs: Date.now() - startedAt, errorPayload: { message: error.message, code: error.code } });
    throw error;
  }
};

module.exports = { generateInterviewReport, generateResumePdf, verifyByokKey, interviewReportSchema };
