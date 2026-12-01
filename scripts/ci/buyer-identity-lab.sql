-- Disposable PostgreSQL fixture only; not a migration or production provider.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='buyer_identity_lab_runtime') THEN
    CREATE ROLE buyer_identity_lab_runtime LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS PASSWORD 'buyer_identity_ci';
  END IF;
END $$;
CREATE SCHEMA IF NOT EXISTS buyer_identity_lab;
REVOKE ALL ON SCHEMA buyer_identity_lab FROM PUBLIC;
GRANT USAGE ON SCHEMA buyer_identity_lab TO buyer_identity_lab_runtime;
CREATE TABLE IF NOT EXISTS buyer_identity_lab.principal (
  id text PRIMARY KEY, status text NOT NULL CHECK (status IN ('PENDING','ACTIVE','SUSPENDED','REVOKED')),
  created_at timestamptz NOT NULL, activated_at timestamptz, revoked_at timestamptz
);
CREATE TABLE IF NOT EXISTS buyer_identity_lab.tenant (id text PRIMARY KEY, active boolean NOT NULL);
CREATE TABLE IF NOT EXISTS buyer_identity_lab.buyer (
  tenant_id text NOT NULL REFERENCES buyer_identity_lab.tenant(id), id text NOT NULL, active boolean NOT NULL,
  PRIMARY KEY (tenant_id,id)
);
CREATE TABLE IF NOT EXISTS buyer_identity_lab.membership (
  tenant_id text NOT NULL, buyer_id text NOT NULL, principal_id text NOT NULL REFERENCES buyer_identity_lab.principal(id),
  status text NOT NULL CHECK (status IN ('PENDING','ACTIVE','SUSPENDED','REVOKED')),
  created_at timestamptz NOT NULL, approved_at timestamptz, expires_at timestamptz NOT NULL, revoked_at timestamptz,
  version integer NOT NULL CHECK (version >= 0), may_probe boolean NOT NULL,
  PRIMARY KEY (tenant_id,buyer_id,principal_id), FOREIGN KEY (tenant_id,buyer_id) REFERENCES buyer_identity_lab.buyer(tenant_id,id)
);
CREATE TABLE IF NOT EXISTS buyer_identity_lab.session (
  token_hash text PRIMARY KEY, tenant_id text NOT NULL, buyer_id text NOT NULL, principal_id text NOT NULL,
  issued_at timestamptz NOT NULL, expires_at timestamptz NOT NULL, revoked_at timestamptz,
  FOREIGN KEY (tenant_id,buyer_id,principal_id) REFERENCES buyer_identity_lab.membership(tenant_id,buyer_id,principal_id)
);
CREATE TABLE IF NOT EXISTS buyer_identity_lab.protected_record (
  tenant_id text NOT NULL, buyer_id text NOT NULL, id text NOT NULL, label text NOT NULL,
  PRIMARY KEY (tenant_id,buyer_id,id), FOREIGN KEY (tenant_id,buyer_id) REFERENCES buyer_identity_lab.buyer(tenant_id,id)
);
CREATE TABLE IF NOT EXISTS buyer_identity_lab.operation (
  tenant_id text NOT NULL, buyer_id text NOT NULL, principal_id text NOT NULL, request_key text NOT NULL, membership_version integer NOT NULL,
  PRIMARY KEY (tenant_id,buyer_id,principal_id,request_key), FOREIGN KEY (tenant_id,buyer_id,principal_id) REFERENCES buyer_identity_lab.membership(tenant_id,buyer_id,principal_id)
);
CREATE TABLE IF NOT EXISTS buyer_identity_lab.audit (
  tenant_id text NOT NULL, buyer_id text NOT NULL, principal_id text NOT NULL, request_key text NOT NULL,
  action text NOT NULL CHECK (action='TEST_PROBE'),
  FOREIGN KEY (tenant_id,buyer_id,principal_id,request_key) REFERENCES buyer_identity_lab.operation(tenant_id,buyer_id,principal_id,request_key)
);
-- The test prevents accidental ID updates; a privileged administrator can still
-- disable triggers, so this is not tamper-proof production identity storage.
CREATE OR REPLACE FUNCTION buyer_identity_lab.immutable_principal_id() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN IF NEW.id IS DISTINCT FROM OLD.id THEN RAISE EXCEPTION 'immutable principal id'; END IF; RETURN NEW; END $$;
DROP TRIGGER IF EXISTS immutable_principal_id ON buyer_identity_lab.principal;
CREATE TRIGGER immutable_principal_id BEFORE UPDATE ON buyer_identity_lab.principal FOR EACH ROW EXECUTE FUNCTION buyer_identity_lab.immutable_principal_id();
-- Disposable mirror of the application's Delivery -> CustomerOrder -> Buyer
-- traversal, with explicit composite scopes absent from production models.
CREATE TABLE IF NOT EXISTS buyer_identity_lab.customer_order (
 tenant_id text NOT NULL, buyer_id text NOT NULL, id text NOT NULL,
 PRIMARY KEY (tenant_id,buyer_id,id), FOREIGN KEY (tenant_id,buyer_id) REFERENCES buyer_identity_lab.buyer(tenant_id,id)
);
CREATE TABLE IF NOT EXISTS buyer_identity_lab.delivery (
 tenant_id text NOT NULL, buyer_id text NOT NULL, id text NOT NULL, order_id text NOT NULL,
 PRIMARY KEY (tenant_id,buyer_id,id), FOREIGN KEY (tenant_id,buyer_id,order_id) REFERENCES buyer_identity_lab.customer_order(tenant_id,buyer_id,id)
);
CREATE TABLE IF NOT EXISTS buyer_identity_lab.assignment (
 tenant_id text NOT NULL, buyer_id text NOT NULL, id text NOT NULL, delivery_id text NOT NULL,
 PRIMARY KEY (tenant_id,buyer_id,id), FOREIGN KEY (tenant_id,buyer_id,delivery_id) REFERENCES buyer_identity_lab.delivery(tenant_id,buyer_id,id)
);
REVOKE ALL ON ALL TABLES IN SCHEMA buyer_identity_lab FROM PUBLIC, buyer_identity_lab_runtime;
CREATE OR REPLACE FUNCTION buyer_identity_lab.scope() RETURNS TABLE (tenant_id text,buyer_id text,principal_id text,version integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT s.tenant_id,s.buyer_id,s.principal_id,m.version FROM buyer_identity_lab.session s
 JOIN buyer_identity_lab.membership m USING (tenant_id,buyer_id,principal_id)
 JOIN buyer_identity_lab.principal p ON p.id=s.principal_id
 JOIN buyer_identity_lab.tenant t ON t.id=s.tenant_id
 JOIN buyer_identity_lab.buyer b ON b.tenant_id=s.tenant_id AND b.id=s.buyer_id
 WHERE s.token_hash=encode(sha256(convert_to(current_setting('buyer_identity_lab.token',true),'UTF8')),'hex')
   AND s.revoked_at IS NULL AND s.issued_at<=clock_timestamp() AND s.expires_at>clock_timestamp()
   AND p.status='ACTIVE' AND p.activated_at IS NOT NULL AND p.created_at<=p.activated_at AND p.activated_at<=clock_timestamp() AND p.revoked_at IS NULL
   AND t.active AND b.active AND m.status='ACTIVE' AND m.may_probe AND m.approved_at IS NOT NULL
   AND m.created_at<=m.approved_at AND m.approved_at<=clock_timestamp() AND m.expires_at>clock_timestamp() AND m.revoked_at IS NULL
$$;
REVOKE ALL ON FUNCTION buyer_identity_lab.scope() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION buyer_identity_lab.scope() TO buyer_identity_lab_runtime;
ALTER TABLE buyer_identity_lab.protected_record ENABLE ROW LEVEL SECURITY;
ALTER TABLE buyer_identity_lab.protected_record FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS scoped_read ON buyer_identity_lab.protected_record;
CREATE POLICY scoped_read ON buyer_identity_lab.protected_record FOR SELECT TO buyer_identity_lab_runtime
 USING (EXISTS (SELECT 1 FROM buyer_identity_lab.scope() s WHERE s.tenant_id=protected_record.tenant_id AND s.buyer_id=protected_record.buyer_id));
GRANT SELECT ON buyer_identity_lab.protected_record TO buyer_identity_lab_runtime;
ALTER TABLE buyer_identity_lab.customer_order ENABLE ROW LEVEL SECURITY;
ALTER TABLE buyer_identity_lab.customer_order FORCE ROW LEVEL SECURITY;
ALTER TABLE buyer_identity_lab.delivery ENABLE ROW LEVEL SECURITY;
ALTER TABLE buyer_identity_lab.delivery FORCE ROW LEVEL SECURITY;
ALTER TABLE buyer_identity_lab.assignment ENABLE ROW LEVEL SECURITY;
ALTER TABLE buyer_identity_lab.assignment FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS scoped_read ON buyer_identity_lab.customer_order;
CREATE POLICY scoped_read ON buyer_identity_lab.customer_order FOR SELECT TO buyer_identity_lab_runtime
 USING (EXISTS (SELECT 1 FROM buyer_identity_lab.scope() s WHERE s.tenant_id=customer_order.tenant_id AND s.buyer_id=customer_order.buyer_id));
DROP POLICY IF EXISTS scoped_read ON buyer_identity_lab.delivery;
CREATE POLICY scoped_read ON buyer_identity_lab.delivery FOR SELECT TO buyer_identity_lab_runtime
 USING (EXISTS (SELECT 1 FROM buyer_identity_lab.scope() s WHERE s.tenant_id=delivery.tenant_id AND s.buyer_id=delivery.buyer_id));
DROP POLICY IF EXISTS scoped_read ON buyer_identity_lab.assignment;
CREATE POLICY scoped_read ON buyer_identity_lab.assignment FOR SELECT TO buyer_identity_lab_runtime
 USING (EXISTS (SELECT 1 FROM buyer_identity_lab.scope() s WHERE s.tenant_id=assignment.tenant_id AND s.buyer_id=assignment.buyer_id));
GRANT SELECT ON buyer_identity_lab.customer_order,buyer_identity_lab.delivery,buyer_identity_lab.assignment TO buyer_identity_lab_runtime;
-- Definer owns tables in the disposable lab. Unlike RLS itself, this function
-- must perform explicit checks and locking before its privileged writes.
CREATE OR REPLACE FUNCTION buyer_identity_lab.record_probe(request_key text, expected_version integer) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE x record;
BEGIN
 IF request_key IS NULL OR request_key !~ '^[a-f0-9]{32}$' OR expected_version IS NULL OR expected_version < 0 THEN
   RAISE EXCEPTION 'denied' USING ERRCODE='P4031'; END IF;
 SELECT s.tenant_id,s.buyer_id,s.principal_id,m.version,s.expires_at AS session_expiry,m.expires_at AS membership_expiry INTO x
 FROM buyer_identity_lab.session s JOIN buyer_identity_lab.membership m USING (tenant_id,buyer_id,principal_id)
 JOIN buyer_identity_lab.principal p ON p.id=s.principal_id
 JOIN buyer_identity_lab.tenant t ON t.id=s.tenant_id
 JOIN buyer_identity_lab.buyer b ON b.tenant_id=s.tenant_id AND b.id=s.buyer_id
 WHERE s.token_hash=encode(sha256(convert_to(current_setting('buyer_identity_lab.token',true),'UTF8')),'hex')
   AND s.revoked_at IS NULL AND s.issued_at<=clock_timestamp() AND s.expires_at>clock_timestamp()
   AND p.status='ACTIVE' AND p.activated_at IS NOT NULL AND p.created_at<=p.activated_at AND p.activated_at<=clock_timestamp() AND p.revoked_at IS NULL
   AND t.active AND b.active AND m.status='ACTIVE' AND m.may_probe AND m.approved_at IS NOT NULL
   AND m.created_at<=m.approved_at AND m.approved_at<=clock_timestamp() AND m.expires_at>clock_timestamp() AND m.revoked_at IS NULL
 FOR SHARE OF s,m,p,t,b;
 IF NOT FOUND OR x.version <> expected_version OR x.session_expiry <= clock_timestamp() OR x.membership_expiry <= clock_timestamp() THEN
   RAISE EXCEPTION 'denied' USING ERRCODE='P4031'; END IF;
 INSERT INTO buyer_identity_lab.operation VALUES (x.tenant_id,x.buyer_id,x.principal_id,request_key,x.version)
 ON CONFLICT DO NOTHING;
 IF NOT FOUND THEN RAISE EXCEPTION 'denied' USING ERRCODE='P4031'; END IF;
 INSERT INTO buyer_identity_lab.audit VALUES (x.tenant_id,x.buyer_id,x.principal_id,request_key,'TEST_PROBE');
END $$;
REVOKE ALL ON FUNCTION buyer_identity_lab.record_probe(text,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION buyer_identity_lab.record_probe(text,integer) TO buyer_identity_lab_runtime;
REVOKE ALL ON FUNCTION buyer_identity_lab.immutable_principal_id() FROM PUBLIC, buyer_identity_lab_runtime;
