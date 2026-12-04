const { sequelize } = require('./config/database');
const { PlanThrottleSetting } = require('./models');
const { createApp } = require('./app');
const { config } = require('./config/env');
const { logger } = require('./utils/logger');
const { installCrashHandlers } = require('./utils/crash-handler');
const interviewService = require('./services/interview.service');
const interviewEvents = require('./services/interview-events.service');

// Must be first: only uncaughtException can kill the process mid-startup.
installCrashHandlers();


/** Boots only after the DB connection is proven. */
const start = async () => {
  try {
    await sequelize.authenticate();
    logger.info(`✅ Database connected (${config.db.host}:${config.db.port}/${config.db.name})`);
    // Product features use quota limits only; progressive throttle is reserved for auth recovery/verification.
    await PlanThrottleSetting.update({ enabled: false }, { where: { enabled: true } });
    // Any background report still marked queued/processing from a prior run was
    // interrupted when the process stopped; mark it failed so History never hangs.
    await interviewService.recoverStaleJobs();
  } catch (error) {
    logger.error(`❌ Database connection failed — refusing to start: ${error.message}`);
    process.exit(1); // no DB → no server
  }

  const app = createApp();
  const server = app.listen(config.port, () => {
    logger.info(`🚀 Auth service running on http://localhost:${config.port} (${config.env})`);
  });

  const shutdown = () => {
    interviewEvents.closeAll();
    server.close(() => process.exit(0));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
};

start();
