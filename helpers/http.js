/* ─────────────────────────────────────────────────────────────────────
   HTTP helpers shared by every controller:
     AppError      an error that carries its HTTP status and a stable code
     asyncHandler  forwards rejected promises to the error middleware
     notFound      JSON 404 for unknown routes
     errorHandler  turns any thrown error into a JSON response
   Error responses always look like:
     { success: false, code: 'SOME_CODE', message: 'Human readable' }
   ───────────────────────────────────────────────────────────────────── */

class AppError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.name    = 'AppError';
    this.status  = status;
    this.code    = code;
    this.details = details;
  }
}

const badRequest = (code, message, details) => new AppError(400, code, message, details);
const forbidden  = (message = 'You do not have permission to do this') => new AppError(403, 'FORBIDDEN', message);
const notFoundError = (message = 'Not found', code = 'NOT_FOUND') => new AppError(404, code, message);
const conflict   = (code, message, details) => new AppError(409, code, message, details);

const asyncHandler = fn => (req, res, next) => {
  Promise.resolve(fn(req, res, next)).catch(next);
};

function notFound(req, res) {
  res.status(404).json({ success: false, code: 'NOT_FOUND', message: `No route for ${req.method} ${req.path}` });
}

/* Postgres error codes that are the caller's fault, not ours. */
const PG_CLIENT_ERRORS = {
  '22P02': [400, 'INVALID_INPUT', 'One of the values has the wrong format'],
  '22007': [400, 'INVALID_DATE',  'Invalid date'],
  '22008': [400, 'INVALID_DATE',  'Date is out of range'],
  '22003': [400, 'OUT_OF_RANGE',  'A number is too large'],
  '22001': [400, 'TOO_LONG',      'A value is too long'],
  '23502': [400, 'MISSING_VALUE', 'A required value is missing'],
  '23503': [409, 'IN_USE',        'This record is linked to other data'],
  '23505': [409, 'DUPLICATE',     'This already exists'],
  '23514': [400, 'INVALID_VALUE', 'A value is not allowed']
};

// eslint-disable-next-line no-unused-vars
function errorHandler(err, req, res, next) {
  if (res.headersSent) return next(err);

  if (err instanceof AppError) {
    const body = { success: false, code: err.code, message: err.message };
    if (err.details !== undefined) body.details = err.details;
    return res.status(err.status).json(body);
  }

  // body-parser
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ success: false, code: 'INVALID_JSON', message: 'Request body is not valid JSON' });
  }
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json({ success: false, code: 'TOO_LARGE', message: 'Request body is too large' });
  }

  if (err && PG_CLIENT_ERRORS[err.code]) {
    const [status, code, message] = PG_CLIENT_ERRORS[err.code];
    return res.status(status).json({ success: false, code, message });
  }

  console.error(`[${new Date().toISOString()}] ${req.method} ${req.originalUrl} failed:`, err);
  res.status(500).json({ success: false, code: 'SERVER_ERROR', message: 'Something went wrong. Please try again.' });
}

module.exports = {
  AppError,
  badRequest,
  forbidden,
  notFoundError,
  conflict,
  asyncHandler,
  notFound,
  errorHandler
};
