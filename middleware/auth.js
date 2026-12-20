const jwt  = require("jsonwebtoken");
const pool = require("./db");
require('dotenv').config();

const TABLE_USERS = process.env.TABLE_USERS || 'users';
const TABLE_ROLES = process.env.TABLE_ROLES || 'roles';

/* ─────────────────────────────────────────────────────────
   Who is calling. A valid signature is not enough: the user
   must still exist and the token's version must match, so
   deleting a user or changing their password / role / shop
   ends their sessions. Looked-up users are cached briefly.
   ───────────────────────────────────────────────────────── */
const USER_TTL_MS = 30 * 1000;
const userCache = new Map(); // user id -> { user, at }

async function currentUser(id) {
  const hit = userCache.get(id);
  if (hit && Date.now() - hit.at < USER_TTL_MS) return hit.user;
  const { rows } = await pool.query(
    `SELECT u.id, u.user_name, u.email, u.shop_id, u.token_version, r.role_type
       FROM ${TABLE_USERS} u
       JOIN ${TABLE_ROLES} r ON r.id = u.role_id
      WHERE u.id = $1`,
    [id]
  );
  const user = rows[0] || null;
  userCache.set(id, { user, at: Date.now() });
  return user;
}

/** Drop a user from the cache after changing or deleting them. */
exports.forgetUser = (id) => { userCache.delete(Number(id)); };

/* ─────────────────────────────────────────────────────────
   verifyToken
   Sets req.user_id, req.user_name, req.email, req.role_type,
   req.user_shop_id and the EFFECTIVE shop, req.shop_id:
     • Admin  → X-Shop-Id header, falls back to shop 1
     • others → always their own shop
   ───────────────────────────────────────────────────────── */
exports.verifyToken = (req, res, next) => {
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
      const user = await currentUser(Number(decoded.user_id));
      if (!user || (decoded.tv ?? 0) !== user.token_version) {
        return res.status(401).json({ success: false, code: 'SESSION_EXPIRED', message: "Your session has ended. Please sign in again." });
      }

      req.user_id      = user.id;
      req.user_name    = user.user_name;
      req.email        = user.email;
      req.role_type    = user.role_type;
      req.user_shop_id = user.shop_id ?? null;

      if (user.role_type === 'Admin') {
        const headerShopId = parseInt(req.headers['x-shop-id'], 10);
        req.shop_id = Number.isInteger(headerShopId) && headerShopId > 0 ? headerShopId : (user.shop_id || 1);
      } else {
        req.shop_id = user.shop_id || 1;
      }
      next();
    } catch (e) {
      next(e);
    }
  });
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
   Role menus are cached for a minute.
   ───────────────────────────────────────────────────────── */
const MENU_TTL_MS = 60 * 1000;
const menuCache = new Map(); // role_type -> { menu, at }

async function roleMenu(roleType) {
  const hit = menuCache.get(roleType);
  if (hit && Date.now() - hit.at < MENU_TTL_MS) return hit.menu;
  const { rows } = await pool.query(
    `SELECT menu FROM ${TABLE_ROLES} WHERE role_type = $1 LIMIT 1`,
    [roleType]
  );
  const menu = rows[0]?.menu || null;
  menuCache.set(roleType, { menu, at: Date.now() });
  return menu;
}

exports.requireMenu = (key) => async (req, res, next) => {
  if (req.role_type === 'Admin') return next();
  try {
    const menu = await roleMenu(req.role_type);
    if (menu?.side_menu?.[key] === true) return next();
    return res.status(403).json({ success: false, code: 'FORBIDDEN', message: 'Your role does not have access to this' });
  } catch (err) {
    next(err);
  }
};
