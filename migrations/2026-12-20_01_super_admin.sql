-- The owner is an Admin with a protected account, never a role that
-- can be selected in Users & roles. Only server provisioning sets it.
ALTER TABLE users ADD COLUMN IF NOT EXISTS is_super_admin boolean NOT NULL DEFAULT false;
CREATE UNIQUE INDEX IF NOT EXISTS users_one_super_admin
  ON users (is_super_admin) WHERE is_super_admin;
