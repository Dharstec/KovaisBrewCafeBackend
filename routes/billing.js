const express    = require("express");
const router     = express.Router();
const controller = require("../controllers/billing.js");
const { verifyToken } = require("../middleware/auth.js");

/* Billing */
router.post("/bills/checkout",        verifyToken, controller.checkout);         // create-or-update + complete, idempotent
router.post("/bills",                 verifyToken, controller.createBill);       // hold a new bill
router.post("/bill/complete/:id",     verifyToken, controller.completeBill);     // complete a held bill (older clients)
router.post("/bill/cancel/:id",       verifyToken, controller.cancelBill);       // cancel a held bill (admin/manager)
router.post("/bills/:id/void",        verifyToken, controller.voidBill);         // void a completed bill (admin/manager)
router.post("/bills/:id/print",       verifyToken, controller.markPrinted);      // count a receipt print

/* Lists and details */
router.get("/pending",                verifyToken, controller.pendingBills);
router.get("/completed",              verifyToken, controller.completedBills);
router.get("/bills/:id",              verifyToken, controller.getBill);

/* Admin corrections (must be before /bills/:id) */
router.put("/bills/completed/:id",    verifyToken, controller.editCompletedBill);
router.delete("/bills/completed/:id", verifyToken, controller.deleteCompletedBill); // now voids, never deletes
router.put("/bills/:id",              verifyToken, controller.updateBill);

module.exports = router;
