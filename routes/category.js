const express = require("express");
const router = express.Router();
const controller = require("../controllers/category.js");
const { verifyToken, requireMenu } = require("../middleware/auth.js");

const canManageMenu = requireMenu("Material");

router.get("/category",          verifyToken, controller.getAllCategories);
router.get("/category_billing",  verifyToken, controller.getAllCategoriesBilling);
router.post("/category",         verifyToken, canManageMenu, controller.createCategory);
router.put("/category/:id",      verifyToken, canManageMenu, controller.updateCategory);
router.delete("/category/:id",   verifyToken, canManageMenu, controller.deleteCategory);

module.exports = router;
