const router = require('express').Router();
const c = require('../controllers/shops');
const { verifyToken, requireAdmin } = require('../middleware/auth');

router.get('/shops',         verifyToken, c.getShops);
router.get('/shops/current', verifyToken, c.getCurrentShop);
router.put('/shops/:id',     verifyToken, requireAdmin, c.updateShop);

module.exports = router;
