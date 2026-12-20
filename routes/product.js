const express    = require("express");
const router     = express.Router();
const c          = require("../controllers/product");
const { verifyToken, requireMenu } = require("../middleware/auth.js");

const canManageMenu = requireMenu("Material"); // same switch that shows the Products screen

/* ── Menu Products ── */
router.get("/products_billing",          verifyToken, c.getAllProductsBilling);          // billing screen
router.get("/products",                  verifyToken, c.getAllProducts);                 // admin list (paginated)
router.get("/products/:id",              verifyToken, c.getProductById);                 // single product
router.post("/products",                 verifyToken, canManageMenu, c.createProduct);   // create
router.put("/products/:id",              verifyToken, canManageMenu, c.updateProduct);   // update
router.patch("/products/:id/availability", verifyToken, c.setAvailability);              // sold out / back on sale
router.patch("/products/:id/toggle",     verifyToken, c.toggleProduct);                  // older clients
router.delete("/products/:id",           verifyToken, canManageMenu, c.deleteProduct);   // soft delete

module.exports = router;
