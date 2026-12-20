const router = require('express').Router();
const ctrl   = require('../controllers/productAddon');
const { verifyToken, requireMenu } = require('../middleware/auth');

const canManageMenu = requireMenu('Material');

router.get   ('/products/:productId/addons', verifyToken, ctrl.getAddons);
router.post  ('/products/:productId/addons', verifyToken, canManageMenu, ctrl.createAddon);
router.delete('/products/addons/:addonId',   verifyToken, canManageMenu, ctrl.deleteAddon);

module.exports = router;
