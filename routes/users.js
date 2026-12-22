const express   = require('express');
const rateLimit = require('express-rate-limit');
const router    = express.Router();
const {
  login, changeOwnPassword,
  createUser, getUsers, updateUser, deleteUser, revokeSessions,
  getRoles, createRole
} = require('../controllers/users');
const { verifyToken, requireAdmin, requireSuperAdmin } = require('../middleware/auth');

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
router.post('/me/password', verifyToken, loginLimiter, changeOwnPassword);

router.post('/users/:id/revoke-sessions', verifyToken, requireSuperAdmin, revokeSessions);

// Admin-only
router.post('/create',        verifyToken, requireAdmin, createUser);
router.get('/users',          verifyToken, requireAdmin, getUsers);
router.put('/users/:id',      verifyToken, requireAdmin, updateUser);
router.delete('/users/:id',   verifyToken, requireAdmin, deleteUser);
router.get('/roles',          verifyToken, requireAdmin, getRoles);
router.post('/roles',         verifyToken, requireSuperAdmin, createRole);

module.exports = router;
