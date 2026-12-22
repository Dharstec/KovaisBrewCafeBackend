const express   = require('express');
const rateLimit = require('express-rate-limit');
const router    = express.Router();
const {
  login, changeOwnPassword,
  createUser, getUsers, updateUser, deleteUser, revokeSessions,
  getRoles, createRole
} = require('../controllers/users');
const { verifyManagement, verifyPlatform, requireAdmin, requireSuperAdmin } = require('../middleware/auth');

/* Slow down password guessing: 10 failed sign-ins per 15 minutes per
   address (successful sign-ins are not counted). */
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: parseInt(process.env.LOGIN_RATE_LIMIT, 10) || 10,
  skipSuccessfulRequests: true,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { success: false, code: 'TOO_MANY_ATTEMPTS', message: 'Too many failed sign-ins. Wait 15 minutes and try again.' }
});

// Public
router.post('/login', loginLimiter, login);

// Signed-in user
router.post('/me/password', verifyPlatform, loginLimiter, changeOwnPassword);

router.post('/users/:id/revoke-sessions', verifyManagement, requireSuperAdmin, revokeSessions);

// Admin-only
router.post('/create',        verifyManagement, requireAdmin, createUser);
router.get('/users',          verifyManagement, requireAdmin, getUsers);
router.put('/users/:id',      verifyManagement, requireAdmin, updateUser);
router.delete('/users/:id',   verifyManagement, requireAdmin, deleteUser);
router.get('/roles',          verifyManagement, requireAdmin, getRoles);
router.post('/roles',         verifyManagement, requireSuperAdmin, createRole);

module.exports = router;
