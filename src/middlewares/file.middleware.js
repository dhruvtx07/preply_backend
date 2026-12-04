const multer = require('multer');

/**
 * Resume upload handling. Memory storage keeps the request stateless — the
 * buffer is parsed for text in the controller and never written to disk.
 * MulterError is translated to a client ApiError by utils/error-handler.
 */
const MAX_FILE_SIZE_BYTES = 5 * 1024 * 1024; // 5MB

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_FILE_SIZE_BYTES,
    files: 1,
  },
});

module.exports = upload;
