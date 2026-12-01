-- Disposable CI database only. Not a migration and not production identity.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='inventory_lab_reader') THEN
    CREATE ROLE inventory_lab_reader LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS PASSWORD 'inventory_lab_ci';
  END IF;
END $$;
CREATE SCHEMA IF NOT EXISTS inventory_lab;
REVOKE ALL ON SCHEMA inventory_lab FROM PUBLIC;
GRANT USAGE ON SCHEMA inventory_lab TO inventory_lab_reader;
CREATE TABLE IF NOT EXISTS inventory_lab.membership (
  tenant_id text NOT NULL, buyer_id text NOT NULL, principal_id text NOT NULL,
  active boolean NOT NULL, expires_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id,buyer_id,principal_id)
);
CREATE TABLE IF NOT EXISTS inventory_lab.session (
  token_hash text PRIMARY KEY, tenant_id text NOT NULL, buyer_id text NOT NULL, principal_id text NOT NULL,
  revoked boolean NOT NULL, expires_at timestamptz NOT NULL,
  FOREIGN KEY (tenant_id,buyer_id,principal_id) REFERENCES inventory_lab.membership(tenant_id,buyer_id,principal_id)
);
CREATE TABLE IF NOT EXISTS inventory_lab.location (
  tenant_id text NOT NULL, buyer_id text NOT NULL, location_id text NOT NULL, active boolean NOT NULL,
  PRIMARY KEY (tenant_id,buyer_id,location_id)
);
CREATE TABLE IF NOT EXISTS inventory_lab.stock (
  tenant_id text NOT NULL, buyer_id text NOT NULL, product_id text NOT NULL, location_id text NOT NULL,
  quantity integer NOT NULL CHECK (quantity >= 0), expires_at timestamptz,
  PRIMARY KEY (tenant_id,buyer_id,product_id,location_id),
  FOREIGN KEY (tenant_id,buyer_id,location_id) REFERENCES inventory_lab.location(tenant_id,buyer_id,location_id)
);
REVOKE ALL ON ALL TABLES IN SCHEMA inventory_lab FROM PUBLIC, inventory_lab_reader;
-- SECURITY DEFINER is owned by the fixture administrator. Do not transfer ownership
-- to the reader. Fixed search_path and fully qualified objects avoid shadowing.
CREATE OR REPLACE FUNCTION inventory_lab.scope() RETURNS TABLE (tenant_id text, buyer_id text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT s.tenant_id, s.buyer_id FROM inventory_lab.session AS s
  JOIN inventory_lab.membership AS m USING (tenant_id,buyer_id,principal_id)
  WHERE s.token_hash=encode(sha256(convert_to(current_setting('inventory_lab.token', true), 'UTF8')),'hex')
    AND NOT s.revoked AND s.expires_at > clock_timestamp()
    AND m.active AND m.expires_at > clock_timestamp()
$$;
REVOKE ALL ON FUNCTION inventory_lab.scope() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION inventory_lab.scope() TO inventory_lab_reader;
ALTER TABLE inventory_lab.location ENABLE ROW LEVEL SECURITY;
ALTER TABLE inventory_lab.location FORCE ROW LEVEL SECURITY;
ALTER TABLE inventory_lab.stock ENABLE ROW LEVEL SECURITY;
ALTER TABLE inventory_lab.stock FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS location_read ON inventory_lab.location;
CREATE POLICY location_read ON inventory_lab.location FOR SELECT TO inventory_lab_reader
  USING (EXISTS (SELECT 1 FROM inventory_lab.scope() AS s WHERE s.tenant_id=location.tenant_id AND s.buyer_id=location.buyer_id));
DROP POLICY IF EXISTS stock_read ON inventory_lab.stock;
CREATE POLICY stock_read ON inventory_lab.stock FOR SELECT TO inventory_lab_reader
  USING (EXISTS (SELECT 1 FROM inventory_lab.scope() AS s WHERE s.tenant_id=stock.tenant_id AND s.buyer_id=stock.buyer_id));
GRANT SELECT ON inventory_lab.location, inventory_lab.stock TO inventory_lab_reader;
