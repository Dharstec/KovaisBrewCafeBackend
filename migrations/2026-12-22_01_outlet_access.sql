-- Existing shop assignments stay in place. An unassigned café administrator
-- previously signed in to the first active outlet. Keep that default, or the
-- first disabled outlet if the whole café is offline. Never cross a café.
UPDATE users u
   SET shop_id = (SELECT s.id FROM shops s WHERE s.cafe_id = u.cafe_id
                   ORDER BY s.is_active DESC, s.id LIMIT 1),
       token_version = token_version + 1, updated_at = NOW()
  FROM roles r
 WHERE u.role_id = r.id AND r.role_type = 'Admin'
   AND NOT u.is_super_admin AND u.shop_id IS NULL;

-- Stop for review instead of assigning an unbound staff account arbitrarily.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM users WHERE NOT is_super_admin AND shop_id IS NULL) THEN
    RAISE EXCEPTION 'Assign an outlet in the same café to each unassigned staff account before upgrading.';
  END IF;
END $$;

ALTER TABLE users ADD CONSTRAINT users_require_outlet
  CHECK (is_super_admin OR shop_id IS NOT NULL);

-- Retire outstanding manager-issued links that would no longer be permitted.
UPDATE password_resets p SET revoked_at = NOW()
  FROM users issuer, roles issuer_role, users target, roles r
 WHERE p.created_by = issuer.id AND p.user_id = target.id AND r.id = target.role_id
   AND p.used_at IS NULL AND p.revoked_at IS NULL AND NOT issuer.is_super_admin
   AND issuer_role.id = issuer.role_id
   AND (issuer_role.role_type <> 'Admin' OR issuer.shop_id IS DISTINCT FROM target.shop_id OR r.role_type = 'Admin');
