const { toId } = require('../helpers/validate');
const jwt  = require("jsonwebtoken");
const pool = require("./db");
require('dotenv').config();

const TABLE_USERS = process.env.TABLE_USERS || 'users';
const TABLE_ROLES = process.env.TABLE_ROLES || 'roles';

/* ─────────────────────────────────────────────────────────
   Who is calling. A valid signature is not enough: the user
   must still exist and the token's version must match, so
   deleting a user or changing their password / role / shop
   ends their sessions. Read the user on each request so sign-out and
   owner changes also take effect across other API processes.
   ───────────────────────────────────────────────────────── */
// The requested outlet is only a selector. The user's database record
// determines the café and whether switching between cafés is allowed.
async function currentUser(id, shopId) {
  const { rows } = await pool.query(
    `SELECT u.id, u.user_name, u.email, u.shop_id, u.token_version, u.is_super_admin,
            u.cafe_id, r.role_type, r.menu, s.id AS selected_shop, s.cafe_id AS selected_cafe,
            (c.is_active AND (c.expires_on IS NULL OR c.expires_on >= CURRENT_DATE)) AS enabled
       FROM ${TABLE_USERS} u
       JOIN cafes c ON c.id = u.cafe_id
       JOIN ${TABLE_ROLES} r ON r.id = u.role_id AND (r.cafe_id IS NULL OR r.cafe_id = u.cafe_id)
       LEFT JOIN shops s ON s.is_active AND s.id = CASE WHEN u.is_super_admin AND r.role_type = 'Admin'
         THEN COALESCE($2::int, (SELECT min(id) FROM shops WHERE cafe_id = u.cafe_id AND is_active))
         ELSE u.shop_id END
      WHERE u.id = $1`,
    [id, shopId]
  );
  return rows[0] || null;
}

// Ordinary routes are for outlet staff. Only routes explicitly registered
// for management or platform access may accept a Super Admin session.
const verify = scope => (req, res, next) => {
  const tokenWithBearer = req.headers["authorization"];
  if (!tokenWithBearer) {
    return res.status(401).json({ success: false, code: 'NO_TOKEN', message: "Please sign in" });
  }

  const parts = tokenWithBearer.split(' ');
  if (parts.length !== 2 || parts[0] !== "Bearer") {
    return res.status(401).json({ success: false, code: 'BAD_TOKEN', message: "Token should be 'Bearer <token>'" });
  }

  jwt.verify(parts[1], process.env.SECRET_CODE, async (err, decoded) => {
    if (err || !decoded || !decoded.user_id) {
      return res.status(401).json({ success: false, code: 'SESSION_EXPIRED', message: "Your session has expired. Please sign in again." });
    }
    try {
      const header = req.headers['x-shop-id'];
      const requestedShop = toId(header);
      const user = await currentUser(Number(decoded.user_id), requestedShop);
      if (!user || (decoded.tv ?? 0) !== user.token_version) {
        return res.status(401).json({ success: false, code: 'SESSION_EXPIRED', message: "Your session has ended. Please sign in again." });
      }

      req.user_id      = user.id;
      req.user_name    = user.user_name;
      req.email        = user.email;
      req.role_type    = user.role_type;
      req.is_super_admin = user.role_type === 'Admin' && user.is_super_admin === true;
      req.token_version = user.token_version;
      req.user_shop_id = user.shop_id ?? null;

      if (req.is_super_admin && scope === 'pos') {
        return res.status(403).json({ success: false, code: 'PLATFORM_ONLY', message: 'Sign in with an outlet account for shop operations.' });
      }
      if (!req.is_super_admin && !user.enabled) {
        return res.status(401).json({ success: false, code: 'CAFE_INACTIVE', message: 'Café access has ended. Contact the provider.' });
      }
      // The owner must be able to restore even the last outlet, discover active
      // outlets and change their password without a working till selection.
      const platformAccess = req.is_super_admin && scope === 'platform';
      if (!req.is_super_admin && (!user.selected_shop || user.selected_cafe !== user.cafe_id)) {
        return res.status(401).json({ success: false, code: 'SHOP_INACTIVE', message: 'Your outlet is unavailable. Contact the Super Admin.' });
      }
      if (!platformAccess && (!user.selected_shop || (header !== undefined && requestedShop !== user.selected_shop))) {
        return res.status(403).json({ success: false, code: 'SHOP_UNAVAILABLE', message: 'Choose an active outlet assigned to this account.' });
      }
      req.menu = req.is_super_admin ? { side_menu: {} } : user.menu;
      req.shop_id = user.selected_shop;
      req.cafe_id = user.selected_cafe;
      next();
    } catch (e) {
      next(e);
    }
  });
};

exports.verifyToken = verify('pos');
exports.verifyManagement = verify('management'); // Requires an active outlet
exports.verifyPlatform = verify('platform'); // Super Admin can work without an outlet

exports.requireSuperAdmin = (req, res, next) => {
  if (!req.is_super_admin) {
    return res.status(403).json({ success: false, code: 'FORBIDDEN', message: 'Super Admin access required' });
  }
  next();
};

/* Admin-only guard — use after verifyToken */
exports.requireAdmin = (req, res, next) => {
  if (req.role_type !== 'Admin') {
    return res.status(403).json({ success: false, code: 'FORBIDDEN', message: 'Admin access required' });
  }
  next();
};

/* Admin or Manager guard — use after verifyToken */
exports.requireAdminOrManager = (req, res, next) => {
  if (req.role_type !== 'Admin' && req.role_type !== 'Manager') {
    return res.status(403).json({ success: false, code: 'FORBIDDEN', message: 'Admin or Manager access required' });
  }
  next();
};

exports.isManager = (req) => req.role_type === 'Admin' || req.role_type === 'Manager';

/* ─────────────────────────────────────────────────────────
   requireMenu('Material')
   Server-side twin of the menu switches the UI already uses
   (roles.menu.side_menu.<key>), so an API call cannot reach a
   screen the user's role does not show. Admin always passes.
   The role is read by ID on every request because names can repeat across cafés.
   ───────────────────────────────────────────────────────── */
exports.requireMenu = key => (req, res, next) => {
  if (req.role_type === 'Admin' || req.menu?.side_menu?.[key] === true) return next();
  return res.status(403).json({ success: false, code: 'FORBIDDEN', message: 'Your role does not have access to this' });
};
