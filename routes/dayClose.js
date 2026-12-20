const router = require('express').Router();
const c = require('../controllers/dayClose');
const { verifyToken } = require('../middleware/auth');

router.get('/day-close',         verifyToken, c.getDay);
router.post('/day-close',        verifyToken, c.closeDay);
router.get('/day-close/history', verifyToken, c.history);

module.exports = router;
