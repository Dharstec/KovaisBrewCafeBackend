const router = require("express").Router();
const c = require("../controllers/coupon");
const { verifyToken, requireAdmin } = require("../middleware/auth.js");

/* Managing coupons is an admin task; any till user may look them up and use them. */
router.post("/coupons",          verifyToken, requireAdmin, c.createCoupon);
router.get("/coupons",           verifyToken, c.getCoupons);
router.post("/coupons/preview",  verifyToken, c.previewCoupon);
router.get("/coupons/:id",       verifyToken, c.getCouponById);
router.put("/coupons/:id",       verifyToken, requireAdmin, c.updateCoupon);
router.delete("/coupons/:id",    verifyToken, requireAdmin, c.deleteCoupon);

router.post("/apply/:billId",    verifyToken, c.applyCoupon);

module.exports = router;
