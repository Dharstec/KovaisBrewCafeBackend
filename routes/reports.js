const router = require('express').Router();
const c = require('../controllers/reports');
const { verifyToken, requireAdminOrManager } = require('../middleware/auth');

const guard = [verifyToken, requireAdminOrManager];

router.get('/reports/sales',      ...guard, c.sales);
router.get('/reports/items',      ...guard, c.items);
router.get('/reports/categories', ...guard, c.categories);
router.get('/reports/hourly',     ...guard, c.hourly);
router.get('/reports/staff',      ...guard, c.staff);
router.get('/reports/voids',      ...guard, c.voids);
router.get('/reports/audit',      ...guard, c.audit);

module.exports = router;
