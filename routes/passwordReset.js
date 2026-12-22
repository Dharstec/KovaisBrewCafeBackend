const express   = require('express');
const rateLimit = require('express-rate-limit');
const router    = express.Router();
const {
  forgotPassword, checkResetLink, resetPassword, createResetLink
} = require('../controllers/passwordReset');
const { verifyManagement, requireAdmin } = require('../middleware/auth');

const perAddress = (limit, message) => rateLimit({
  windowMs: 15 * 60 * 1000,
  limit,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { success: false, code: 'TOO_MANY_ATTEMPTS', message }
});

/* "Forgot password?" e-mails: 5 requests per 15 minutes per address. */
const forgotLimiter = perAddress(parseInt(process.env.FORGOT_RATE_LIMIT, 10) || 5,
  'Too many reset requests. Wait 15 minutes and try again.');
/* Opening and using a link: plenty for a person, too few for guessing. */
const linkLimiter = perAddress(30, 'Too many tries. Wait 15 minutes and try again.');

// Public
router.post('/password/forgot',      forgotLimiter, forgotPassword);
router.post('/password/reset/check', linkLimiter,   checkResetLink);
router.post('/password/reset',       linkLimiter,   resetPassword);

// Admin-only: a link to share with the user (e.g. on WhatsApp)
router.post('/users/:id/reset-link', verifyManagement, requireAdmin, createResetLink);

module.exports = router;
