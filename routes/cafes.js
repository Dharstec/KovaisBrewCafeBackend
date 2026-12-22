const router = require('express').Router();
const c = require('../controllers/cafes');
const { verifyToken, requireSuperAdmin } = require('../middleware/auth');

router.get('/platform/cafes',            verifyToken, requireSuperAdmin, c.getCafes);
router.post('/platform/cafes',           verifyToken, requireSuperAdmin, c.createCafe);
router.patch('/platform/cafes/:id',      verifyToken, requireSuperAdmin, c.updateCafe);
router.post('/platform/cafes/:id/shops', verifyToken, requireSuperAdmin, c.createShop);

module.exports = router;
