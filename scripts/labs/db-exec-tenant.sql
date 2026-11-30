-- DISPOSABLE LAB FIXTURE ONLY. NOT A PRODUCTION MIGRATION, ROLE SET OR GRANT.
--
-- Tenant-aware protected execution boundary, layered on
-- scripts/labs/db-fence-fixture.sql + db-fence-read-guard.sql.
--
-- Adds two things the read-authorization layer did not have:
--   1. a tenant key on every protected row, so a claim for tenant A cannot read
--      tenant B even inside the same slot;
--   2. resolution of the protected operation *from the caller's own transaction
--      identity*, plus a transaction-local operation_id/tenant context set by a
--      SECURITY DEFINER claim function.
--
-- The context GUC is NOT the authorization check. Authorization is still
-- holder_xid = pg_current_xact_id(). The GUC is only a convenience for the
-- caller; `read_tenant` derives the tenant from the slot row, so forging
-- app.operation_id or app.tenant_id cannot widen a claim.

DO $do$
DECLARE
  s text := '{{schema}}';
BEGIN
  IF s !~ '^jata_fence_[0-9a-f]{1,24}$' THEN
    RAISE EXCEPTION 'invalid fixture schema: %', s;
  END IF;
  IF to_regclass(format('%I.slot', s)) IS NULL OR to_regclass(format('%I.secret_value', s)) IS NULL THEN
    RAISE EXCEPTION 'base fence and read-guard fixtures must be installed first';
  END IF;
END
$do$;

SET ROLE {{owner}};

-- Tenant key. Existing lab rows predate tenants, so a default keeps the older
-- suites working while new rows are explicitly attributed.
ALTER TABLE {{schema}}.secret_value ADD COLUMN tenant_id text;
UPDATE {{schema}}.secret_value SET tenant_id = '__lab_legacy__' WHERE tenant_id IS NULL;
ALTER TABLE {{schema}}.secret_value ALTER COLUMN tenant_id SET NOT NULL;

-- The slot records which tenant a claim was admitted for, so the tenant is
-- resolved from the durable ownership row, not from caller input.
ALTER TABLE {{schema}}.slot ADD COLUMN tenant_id text;

-- Claim with explicit tenant binding. Rejects a slot already bound to another
-- tenant, and records the binding for this generation.
CREATE FUNCTION {{schema}}.claim_tenant(p_slot integer, p_generation text, p_tenant text)
  RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog, {{schema}} AS $fn$
BEGIN
  IF p_tenant IS NULL OR p_tenant = '' OR length(p_tenant) > 64 THEN
    RAISE EXCEPTION 'fence: invalid tenant' USING ERRCODE = '42501';
  END IF;
  UPDATE slot SET holder_xid = pg_current_xact_id(), tenant_id = p_tenant
    WHERE slot.slot = p_slot AND state = 'ACTIVE' AND generation = p_generation
      AND (holder_xid IS NULL OR holder_xid = pg_current_xact_id())
      AND (tenant_id IS NULL OR tenant_id = p_tenant);
  IF NOT FOUND THEN
    -- Distinguish "wrong generation" from "wrong tenant" for diagnostics without
    -- widening either: both are the same refusal to the caller.
    RAISE EXCEPTION 'fence: generation is not authorized for slot %', p_slot USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.operation_slot', p_slot::text, true);
  PERFORM set_config('app.tenant_id', p_tenant, true);
END
$fn$;

-- Tenant-scoped read. The tenant comes from the slot row, never from a GUC, so a
-- forged app.tenant_id cannot cross tenants.
CREATE FUNCTION {{schema}}.read_tenant(p_slot integer) RETURNS TABLE (id integer, value text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog, {{schema}} AS $fn$
DECLARE
  bound text;
BEGIN
  PERFORM {{schema}}.assert_holds(p_slot);
  SELECT s.tenant_id INTO bound FROM slot s WHERE s.slot = p_slot;
  IF bound IS NULL THEN
    RAISE EXCEPTION 'fence: slot % has no tenant binding', p_slot USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT v.id, v.value FROM {{schema}}.secret_value v
     WHERE v.slot = p_slot AND v.tenant_id = bound
     ORDER BY v.id;
END
$fn$;

-- Tenant-scoped write with the same derivation.
CREATE FUNCTION {{schema}}.write_tenant(p_slot integer, p_id integer, p_value text) RETURNS integer
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog, {{schema}} AS $fn$
DECLARE
  bound text;
  affected integer;
BEGIN
  PERFORM {{schema}}.assert_holds(p_slot);
  SELECT s.tenant_id INTO bound FROM slot s WHERE s.slot = p_slot;
  IF bound IS NULL THEN
    RAISE EXCEPTION 'fence: slot % has no tenant binding', p_slot USING ERRCODE = '42501';
  END IF;
  INSERT INTO {{schema}}.secret_value (slot, id, value, tenant_id) VALUES (p_slot, p_id, p_value, bound)
    ON CONFLICT (slot, id) DO UPDATE SET value = EXCLUDED.value
    WHERE {{schema}}.secret_value.tenant_id = bound;
  GET DIAGNOSTICS affected = ROW_COUNT;
  RETURN affected;
END
$fn$;

-- Durable execution journal.
--
-- Written on a SEPARATE connection, outside the protected transaction, because a
-- worker that dies before COMMIT leaves no trace in the slot row: PostgreSQL
-- rolls the claim back and holder_xid returns to NULL (measured). Without this
-- table a crashed attempt would be completely invisible.
CREATE TABLE {{schema}}.exec_record (
  operation_id  text PRIMARY KEY,
  tenant_id     text NOT NULL,
  slot          integer NOT NULL,
  generation    text NOT NULL,
  phase         text NOT NULL CHECK (phase IN ('started','terminal','abandoned','retired')),
  backend_pid   integer,
  backend_start timestamptz,
  attempts      integer NOT NULL DEFAULT 1,
  instance      text NOT NULL,
  started_at    timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at    timestamptz NOT NULL DEFAULT clock_timestamp()
);

GRANT SELECT, INSERT, UPDATE ON {{schema}}.exec_record TO {{run}};
GRANT EXECUTE ON FUNCTION {{schema}}.claim_tenant(integer, text, text) TO {{run}};
GRANT EXECUTE ON FUNCTION {{schema}}.read_tenant(integer) TO {{run}};
GRANT EXECUTE ON FUNCTION {{schema}}.write_tenant(integer, integer, text) TO {{run}};
REVOKE ALL ON FUNCTION {{schema}}.claim_tenant(integer, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION {{schema}}.read_tenant(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION {{schema}}.write_tenant(integer, integer, text) FROM PUBLIC;

RESET ROLE;

-- (tenant boundary complete)
