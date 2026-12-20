-- =====================================================================
-- 2026-12-20_04_password_resets
--
-- One-time links to set a new password: e-mailed from "Forgot password?"
-- on the sign-in page, or made by an admin in Users & Roles and shared.
-- Only a SHA-256 of each token is stored, never the token itself.
-- A link also remembers the user's token_version: any later password,
-- role or shop change bumps that, so older links stop working by
-- themselves. The rows double as a record of who asked for or made a
-- link, and when it was used.
--
-- Adds a table only: safe to apply before or after the new backend.
-- =====================================================================

CREATE TABLE IF NOT EXISTS password_resets (
  id          serial       PRIMARY KEY,
  user_id     integer      NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash  char(64)     NOT NULL UNIQUE,
  user_token_version integer NOT NULL DEFAULT 0,                    -- users.token_version when made
  created_by  integer      REFERENCES users(id) ON DELETE SET NULL, -- admin who made it; NULL = asked for by e-mail
  created_ip  varchar(64),
  created_at  timestamptz  NOT NULL DEFAULT now(),
  expires_at  timestamptz  NOT NULL,
  used_at     timestamptz,                                          -- the password was set with it
  revoked_at  timestamptz                                           -- replaced by a newer link, or another link was used
);

CREATE INDEX IF NOT EXISTS password_resets_user_idx ON password_resets (user_id, created_at DESC);
