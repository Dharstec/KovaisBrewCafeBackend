-- =====================================================================
-- 2026-12-20_03_drop_login_otp
--
-- Sign-in is now username (or email) + password for every role, admins
-- included. The one-time-password columns used by the old admin e-mail
-- OTP step are no longer read or written.
--
-- Apply AFTER the new backend is deployed (the previous backend writes
-- these columns during admin sign-in).
-- =====================================================================

ALTER TABLE users DROP COLUMN IF EXISTS otp_code;
ALTER TABLE users DROP COLUMN IF EXISTS expires_at;
