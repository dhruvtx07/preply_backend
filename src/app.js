const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const cookieParser = require('cookie-parser');
const { config } = require('./config/env');
const { buildApiRouter } = require('./routes');
const { buildHealthRoutes } = require('./routes/health.routes');
const { errorHandler, notFoundHandler } = require('./utils/error-handler');

const buildCorsOptions = () => ({
  origin: (origin, callback) => {
    if (config.isProd) {
      return config.cors.origins.includes(origin) || callback(null, config.cors.origins.includes(origin));
    }
    return callback(null, true); // dev: allow any origin (frontend uses cookies)
  },
  credentials: true,
});

const createApp = () => {
  const app = express();

  app.use(helmet({ contentSecurityPolicy: false }));
  app.use(cors(buildCorsOptions()));
  // rawBody is kept for signed payment webhooks; the parsed body is unchanged.
  app.use(express.json({
    limit: '10kb',
    verify: (req, res, buffer) => { req.rawBody = Buffer.from(buffer); },
  }));
  app.use(cookieParser());

  // Health probes (public): /health for server liveness, /health/db for DB connectivity
  app.use('/health', buildHealthRoutes());
  app.use('/api/v1', buildApiRouter());

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
};

module.exports = { createApp };
