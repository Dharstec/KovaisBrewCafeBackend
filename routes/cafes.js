const router = require('express').Router();
const c = require('../controllers/cafes');
const { verifyPlatform, requireSuperAdmin } = require('../middleware/auth');

router.get('/platform/cafes',            verifyPlatform, requireSuperAdmin, c.getCafes);
router.post('/platform/cafes',           verifyPlatform, requireSuperAdmin, c.createCafe);
router.patch('/platform/cafes/:id',      verifyPlatform, requireSuperAdmin, c.updateCafe);
router.post('/platform/cafes/:id/shops', verifyPlatform, requireSuperAdmin, c.createShop);
router.patch('/platform/cafes/:id/shops/:shopId', verifyPlatform, requireSuperAdmin, c.setShopAccess);

module.exports = router;
