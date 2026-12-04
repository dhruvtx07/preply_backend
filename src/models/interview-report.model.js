const { DataTypes, Op } = require('sequelize');
const { sequelize } = require('../config/database');
const { badRequest } = require('../utils/error');

/**
 * Interview reports — the stored output of one billable `ai_request`
 * consumption. Ownership is scoped in every read (findByIdForUser /
 * listForUser); controllers never trust a client-supplied user id.
 */
const REPORT_STATUSES = ['queued', 'processing', 'ready', 'failed'];

const InterviewReport = sequelize.define('InterviewReport', {
  id: { type: DataTypes.BIGINT.UNSIGNED, autoIncrement: true, primaryKey: true },
  userId: { type: DataTypes.BIGINT.UNSIGNED, allowNull: false },
  title: { type: DataTypes.STRING(191), allowNull: false },
  jobDescription: { type: DataTypes.TEXT, allowNull: false },
  resume: { type: DataTypes.TEXT({ length: 'medium' }), allowNull: true },
  selfDescription: { type: DataTypes.TEXT, allowNull: true },
  matchScore: { type: DataTypes.INTEGER.UNSIGNED, allowNull: true },
  technicalQuestions: { type: DataTypes.JSON, allowNull: true },
  behavioralQuestions: { type: DataTypes.JSON, allowNull: true },
  skillGaps: { type: DataTypes.JSON, allowNull: true },
  preparationPlan: { type: DataTypes.JSON, allowNull: true },
  status: {
    type: DataTypes.ENUM(...REPORT_STATUSES),
    allowNull: false,
    defaultValue: 'ready',
  },
  stage: { type: DataTypes.STRING(64), allowNull: true },
  errorCode: { type: DataTypes.STRING(64), allowNull: true },
  errorMessage: { type: DataTypes.STRING(500), allowNull: true },
  startedAt: { type: DataTypes.DATE, allowNull: true },
  completedAt: { type: DataTypes.DATE, allowNull: true },
  seenAt: { type: DataTypes.DATE, allowNull: true },
  // Cached generated artifact; deliberately omitted from serializeReport and
  // list queries so it is only ever served by the authorized download route.
  resumePdf: { type: DataTypes.BLOB('medium'), allowNull: true },
  resumePdfCreatedAt: { type: DataTypes.DATE, allowNull: true },
}, {
  tableName: 'interview_reports',
});

/** Numbers for ids/scores, stable arrays for the JSON payloads. */
const serializeReport = (row) => {
  const plain = row && row.get ? row.get({ plain: true }) : row;
  if (!plain) return null;
  return {
    id: Number(plain.id),
    userId: plain.userId === null || plain.userId === undefined ? null : Number(plain.userId),
    title: plain.title,
    status: plain.status || 'ready',
    stage: plain.stage ?? null,
    errorCode: plain.errorCode ?? null,
    errorMessage: plain.errorMessage ?? null,
    startedAt: plain.startedAt ?? null,
    completedAt: plain.completedAt ?? null,
    seenAt: plain.seenAt ?? null,
    jobDescription: plain.jobDescription,
    resume: plain.resume,
    selfDescription: plain.selfDescription,
    matchScore: plain.matchScore === null || plain.matchScore === undefined ? null : Number(plain.matchScore),
    technicalQuestions: plain.technicalQuestions ?? [],
    behavioralQuestions: plain.behavioralQuestions ?? [],
    skillGaps: plain.skillGaps ?? [],
    preparationPlan: plain.preparationPlan ?? [],
    createdAt: plain.createdAt,
  };
};

/** Lightweight list shape — report bodies are only fetched in the detail view. */
const LIST_FIELDS = [
  'id',
  'title',
  'matchScore',
  'status',
  'stage',
  'errorCode',
  'errorMessage',
  'startedAt',
  'completedAt',
  'seenAt',
  'createdAt',
];

const findByIdForUser = async (id, userId) =>
  InterviewReport.findOne({ where: { id, userId } });

const encodeCursor = (row) => Buffer.from(
  JSON.stringify({ c: new Date(row.createdAt).toISOString(), id: Number(row.id) }),
  'utf8',
).toString('base64url');

const decodeCursor = (raw) => {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(Buffer.from(String(raw), 'base64url').toString('utf8'));
    const createdAt = new Date(parsed?.c);
    const id = Number(parsed?.id);
    if (Number.isNaN(createdAt.getTime()) || !Number.isInteger(id) || id <= 0) {
      throw new Error('Malformed cursor');
    }
    return { createdAt, id };
  } catch {
    throw badRequest('Invalid pagination cursor.', { field: 'cursor' });
  }
};

const listForUser = async (userId, { cursor = null, limit = 10 } = {}) => {
  const safeLimit = Math.min(100, Math.max(1, Number(limit) || 10));
  const decoded = decodeCursor(cursor);

  const where = { userId };
  if (decoded) {
    where[Op.or] = [
      { createdAt: { [Op.lt]: decoded.createdAt } },
      { createdAt: decoded.createdAt, id: { [Op.lt]: decoded.id } },
    ];
  }

  const [fetched, total] = await Promise.all([
    InterviewReport.findAll({
      where,
      order: [['createdAt', 'DESC'], ['id', 'DESC']],
      limit: safeLimit + 1,
      attributes: LIST_FIELDS,
    }),
    InterviewReport.count({ where: { userId } }),
  ]);

  const hasMore = fetched.length > safeLimit;
  const rows = hasMore ? fetched.slice(0, safeLimit) : fetched;
  const nextCursor = hasMore && rows.length ? encodeCursor(rows[rows.length - 1]) : null;

  return {
    rows,
    pagination: {
      limit: safeLimit,
      total,
      hasMore,
      nextCursor,
    },
  };
};

const createForUser = async (input, options = {}) => InterviewReport.create(input, options);

const ACTIVE_STATUSES = ['queued', 'processing'];
const TERMINAL_STATUSES = ['ready', 'failed'];

const countActiveForUser = async (userId) =>
  InterviewReport.count({ where: { userId, status: { [Op.in]: ACTIVE_STATUSES } } });

const listPendingAndUnseenForUser = async (userId) =>
  InterviewReport.findAll({
    where: {
      userId,
      [Op.or]: [
        { status: { [Op.in]: ACTIVE_STATUSES } },
        { status: { [Op.in]: TERMINAL_STATUSES }, seenAt: null },
      ],
    },
    order: [['createdAt', 'DESC'], ['id', 'DESC']],
    attributes: LIST_FIELDS,
  });

const markSeenForUser = async (id, userId, now = new Date()) => {
  const [updated] = await InterviewReport.update(
    { seenAt: now },
    {
      where: {
        id,
        userId,
        status: { [Op.in]: TERMINAL_STATUSES },
        seenAt: null,
      },
    },
  );
  return updated > 0;
};

const failStaleProcessingJobs = async (now = new Date()) =>
  InterviewReport.update(
    {
      status: 'failed',
      stage: 'failed',
      errorCode: 'SERVER_RESTARTED',
      errorMessage: 'Generation was interrupted by a server restart. Please start a new session.',
      completedAt: now,
      seenAt: null,
    },
    {
      where: {
        status: { [Op.in]: ACTIVE_STATUSES },
      },
    },
  );

module.exports = {
  InterviewReport,
  REPORT_STATUSES,
  ACTIVE_STATUSES,
  TERMINAL_STATUSES,
  serializeReport,
  findByIdForUser,
  listForUser,
  createForUser,
  countActiveForUser,
  listPendingAndUnseenForUser,
  markSeenForUser,
  failStaleProcessingJobs,
  LIST_FIELDS,
};
