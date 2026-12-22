const router = require('express').Router();
const c = require('../controllers/shops');
const { verifyManagement, verifyPlatform, requireSuperAdmin } = require('../middleware/auth');

router.get('/shops',         verifyPlatform, c.getShops);
router.get('/shops/current', verifyManagement, c.getCurrentShop);
router.put('/shops/:id',     verifyManagement, requireSuperAdmin, c.updateShop);

module.exports = router;
