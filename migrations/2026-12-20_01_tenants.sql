-- Existing outlets belong to one business. Separate customers are added
-- explicitly from the platform panel. The original shop IDs stay intact.
CREATE TABLE cafes (
  id         serial PRIMARY KEY,
  name       varchar(150) NOT NULL,
  plan       varchar(60) NOT NULL DEFAULT 'Monthly',
  expires_on date,
  is_active  boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO cafes (name, plan)
SELECT COALESCE((SELECT COALESCE(NULLIF(receipt_title,''),name) FROM shops ORDER BY id LIMIT 1),'Original café'), 'Internal';

ALTER TABLE shops ADD COLUMN cafe_id integer NOT NULL DEFAULT 1 REFERENCES cafes(id);
ALTER TABLE users ADD COLUMN cafe_id integer NOT NULL DEFAULT 1 REFERENCES cafes(id);
ALTER TABLE roles ADD COLUMN cafe_id integer REFERENCES cafes(id);
-- Only the built-in roles are common to every café.
-- Preserve existing privileges. The old common Manager role may be absent on older deployments.
INSERT INTO roles (role_type, role_behaviour, menu)
SELECT 'Manager', role_behaviour, menu FROM roles WHERE role_type = 'Admin'
  AND NOT EXISTS (SELECT 1 FROM roles WHERE role_type = 'Manager') LIMIT 1;
UPDATE roles SET cafe_id = 1 WHERE role_type NOT IN ('Admin', 'User', 'Manager');
CREATE INDEX users_cafe_id_idx ON users(cafe_id);
CREATE INDEX shops_cafe_id_idx ON shops(cafe_id);
CREATE UNIQUE INDEX roles_cafe_name_idx ON roles(cafe_id, lower(role_type)) WHERE cafe_id IS NOT NULL;
ALTER TABLE shops ADD CONSTRAINT shops_cafe_id_id_unique UNIQUE (cafe_id, id);
ALTER TABLE users ADD CONSTRAINT users_shop_same_cafe
  FOREIGN KEY (cafe_id, shop_id) REFERENCES shops(cafe_id, id);

CREATE TABLE platform_audit (
  id serial PRIMARY KEY,
  actor_id integer NOT NULL,
  cafe_id integer NOT NULL REFERENCES cafes(id),
  action text NOT NULL,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
