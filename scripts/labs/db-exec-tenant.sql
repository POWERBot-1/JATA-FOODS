-- DISPOSABLE LAB FIXTURE ONLY. NOT A PRODUCTION MIGRATION, ROLE SET OR GRANT.
--
-- Tenant-aware protected execution boundary, generation lifecycle and terminal
-- verification, layered on scripts/labs/db-fence-fixture.sql and
-- db-fence-read-guard.sql.
--
-- Three separate proof obligations live here and must not be conflated:
--   1. AUTHORIZATION - a protected read is only legal inside the transaction that
--      holds the slot (holder_xid = pg_current_xact_id(), enforced by RLS);
--   2. GENERATION OWNERSHIP - a generation is allocated monotonically, consumed
--      exactly once by a claim, and can never be presented again;
--   3. TERMINAL VERIFICATION - a backend may be reused only after a privileged,
--      separate observer reports it really finished.
--
-- The context GUC is NOT the authorization check. `read_tenant` derives the
-- tenant from the slot row, so forging app.tenant_id cannot widen a claim.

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

-- =====================================================================
--  GENERATION LIFECYCLE: one-time consumption, replay impossible
-- =====================================================================
--
-- Measured defect this replaces (probe 54): a generation was a bare string
-- checked only against the slot row, so
--   * one generation could be ADMITTED on two different slots at once;
--   * after revoke + re-admit with the SAME string, a consumed generation
--     could be CLAIMED again by another connection.
-- Generation identity was therefore not durable, and "never reuse" rested on
-- application discipline.
--
-- Replacement model:
--   * the generation is allocated by a sequence (monotonic, never reused) and
--     the workload role cannot call the allocator;
--   * every generation has exactly one durable row with its own lifecycle;
--   * ADMITTED -> CONSUMED is a one-way transition performed by the claim;
--   * the slot additionally gets a holder_epoch that is bumped on EVERY
--     admission, so a claim that started before a re-admission can never
--     commit against the new epoch.
SET ROLE {{owner}};

-- The allocator is intentionally NOT granted to {{run}}: a workload that can
-- mint its own generation could manufacture authorization.
CREATE SEQUENCE {{schema}}.exec_generation_seq AS bigint MINVALUE 1 START 1 NO CYCLE;
REVOKE ALL ON SEQUENCE {{schema}}.exec_generation_seq FROM PUBLIC;

-- One durable row per generation. state transitions are CHECK-guarded and the
-- primary key makes a second admission of the same generation impossible even
-- for a caller that knows the string.
CREATE TABLE {{schema}}.exec_generation (
  generation   text PRIMARY KEY,
  slot         integer NOT NULL CHECK (slot BETWEEN 0 AND 7),
  tenant_id    text NOT NULL,
  state        text NOT NULL CHECK (state IN ('ADMITTED', 'CONSUMED', 'REVOKED')),
  holder_xid   xid8,
  bound_pid    integer,
  operation_id text,
  admitted_at  timestamptz NOT NULL DEFAULT clock_timestamp(),
  consumed_at  timestamptz
);

-- A slot may hold at most one ADMITTED generation. A partial unique index is the
-- database-level statement of that rule rather than a procedural check.
CREATE UNIQUE INDEX exec_generation_one_admitted_per_slot
  ON {{schema}}.exec_generation (slot) WHERE state = 'ADMITTED';

REVOKE ALL ON {{schema}}.exec_generation FROM PUBLIC;
GRANT SELECT (generation, slot, tenant_id, state, operation_id) ON {{schema}}.exec_generation TO {{run}};

-- Monotonic allocation, engine-side only.
CREATE FUNCTION {{schema}}.allocate_generation() RETURNS text
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, {{schema}} AS $fn$
  SELECT lpad(nextval('exec_generation_seq')::text, 20, '0')
$fn$;
REVOKE ALL ON FUNCTION {{schema}}.allocate_generation() FROM PUBLIC;

-- Admission: allocate a NEW generation and bind it to the slot in one statement
-- sequence, taking the slot row lock so concurrent admissions serialize.
CREATE FUNCTION {{schema}}.admit_generation(p_slot integer, p_tenant text, p_operation text)
  RETURNS text LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, {{schema}} AS $fn$
DECLARE
  g text;
BEGIN
  IF p_tenant IS NULL OR p_tenant = '' OR length(p_tenant) > 64 THEN
    RAISE EXCEPTION 'fence: invalid tenant' USING ERRCODE = '42501';
  END IF;
  IF p_operation IS NULL OR p_operation = '' OR length(p_operation) > 64 THEN
    RAISE EXCEPTION 'fence: invalid operation id' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM slot WHERE slot.slot = p_slot AND state IN ('FREE', 'REVOKED') FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'fence: slot is not free for admission' USING ERRCODE = '42501';
  END IF;
  g := {{schema}}.allocate_generation();
  INSERT INTO exec_generation (generation, slot, tenant_id, state, operation_id)
    VALUES (g, p_slot, p_tenant, 'ADMITTED', p_operation);
  UPDATE slot SET state = 'ACTIVE', generation = g, holder_xid = NULL,
                  tenant_id = p_tenant, admitted_at = clock_timestamp()
    WHERE slot.slot = p_slot;
  RETURN g;
END
$fn$;
REVOKE ALL ON FUNCTION {{schema}}.admit_generation(integer, text, text) FROM PUBLIC;

-- The workload-facing claim. Refuses unless the generation is still ADMITTED,
-- then consumes it exactly once. A replay arrives with state = 'CONSUMED' and is
-- refused by the same statement that would otherwise authorize it.
CREATE FUNCTION {{schema}}.claim_generation(p_slot integer, p_generation text, p_tenant text)
  RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, {{schema}} AS $fn$
DECLARE
  pid integer := pg_backend_pid();
BEGIN
  PERFORM {{schema}}.require_deadline(4000);
  UPDATE exec_generation SET state = 'CONSUMED', holder_xid = pg_current_xact_id(),
                             bound_pid = pid, consumed_at = clock_timestamp()
    WHERE generation = p_generation AND slot = p_slot AND tenant_id = p_tenant
      AND state = 'ADMITTED';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'fence: generation is not available for claim' USING ERRCODE = '42501';
  END IF;
  UPDATE slot SET holder_xid = pg_current_xact_id(), tenant_id = p_tenant,
                  holder_pid = pid, holder_epoch = holder_epoch + 1
    WHERE slot.slot = p_slot AND state = 'ACTIVE' AND generation = p_generation
      AND (holder_xid IS NULL OR holder_xid = pg_current_xact_id());
  IF NOT FOUND THEN
    RAISE EXCEPTION 'fence: slot no longer holds this generation' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.operation_slot', p_slot::text, true);
END
$fn$;
REVOKE ALL ON FUNCTION {{schema}}.claim_generation(integer, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION {{schema}}.claim_generation(integer, text, text) TO {{run}};

-- Revocation that also closes the generation row.
--
-- The base fixture's revoke() clears slot.generation but knows nothing about the
-- generation table, so a revoked slot would keep an ADMITTED row and the
-- one-admitted-per-slot index would then refuse every later admission. This
-- wrapper keeps both sides consistent. It still takes the slot row lock, so it
-- cannot commit over a live claim.
CREATE FUNCTION {{schema}}.revoke_generation(p_slot integer, p_generation text)
  RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, {{schema}} AS $fn$
BEGIN
  PERFORM 1 FROM slot WHERE slot.slot = p_slot FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'fence: unknown slot' USING ERRCODE = '42501';
  END IF;
  UPDATE exec_generation SET state = 'REVOKED'
    WHERE generation = p_generation AND slot = p_slot AND state IN ('ADMITTED', 'CONSUMED');
  UPDATE slot SET state = 'REVOKED', generation = NULL, holder_xid = NULL
    WHERE slot.slot = p_slot AND state = 'ACTIVE' AND generation = p_generation;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'fence: revoke target is not the active generation' USING ERRCODE = '42501';
  END IF;
  RETURN true;
END
$fn$;
REVOKE ALL ON FUNCTION {{schema}}.revoke_generation(integer, text) FROM PUBLIC;

RESET ROLE;

-- =====================================================================
--  DEADLINE POLICY AT THE DATABASE BOUNDARY
-- =====================================================================
--
-- Measured (probes 54b, 55-58): the workload role can run
--   SET statement_timeout = 0
-- and remove its own only deadline; a statement_timeout set by an enclosing
-- function via set_config() does NOT govern a nested statement (only a
-- function-level SET clause does); REVOKE SET ON PARAMETER has no effect on
-- statement_timeout; an ALTER ROLE default is overridden by the client's own
-- startup option. The database cannot stop a login role from arming its own
-- deadline to zero before protected work starts.
--
-- What it CAN do is refuse to execute protected work unless a bounded deadline
-- is already armed, so "no deadline" and "infinite deadline" both fail closed.
SET ROLE {{owner}};

CREATE FUNCTION {{schema}}.require_deadline(p_max_ms integer DEFAULT 4000)
  RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, {{schema}} AS $fn$
DECLARE
  armed text := current_setting('statement_timeout');
  ms integer;
BEGIN
  ms := CASE
          WHEN armed ~ '^[0-9]+ms$'  THEN replace(armed, 'ms', '')::integer
          WHEN armed ~ '^[0-9]+s$'   THEN replace(armed, 's', '')::integer * 1000
          WHEN armed ~ '^[0-9]+min$' THEN replace(armed, 'min', '')::integer * 60000
          WHEN armed ~ '^[0-9]+$'    THEN armed::integer
          ELSE -1
        END;
  IF ms <= 0 OR ms > p_max_ms THEN
    RAISE EXCEPTION 'fence: execution deadline is not armed within % ms (armed: %)', p_max_ms, armed
      USING ERRCODE = '42501';
  END IF;
  RETURN ms;
END
$fn$;
REVOKE ALL ON FUNCTION {{schema}}.require_deadline(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION {{schema}}.require_deadline(integer) TO {{run}};

-- Deadline-guarded tenant read; the entry point protected work must use.
CREATE FUNCTION {{schema}}.read_tenant_guarded(p_slot integer, p_max_ms integer DEFAULT 4000)
  RETURNS TABLE (id integer, value text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, {{schema}} AS $fn$
BEGIN
  PERFORM {{schema}}.require_deadline(p_max_ms);
  RETURN QUERY SELECT * FROM {{schema}}.read_tenant(p_slot);
END
$fn$;
REVOKE ALL ON FUNCTION {{schema}}.read_tenant_guarded(integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION {{schema}}.read_tenant_guarded(integer, integer) TO {{run}};

RESET ROLE;

-- =====================================================================
--  TERMINAL VERIFIER (privilege-separated)
-- =====================================================================
--
-- Measured facts that shape this section:
--   * a role WITHOUT pg_monitor still sees other sessions' pg_stat_activity ROW,
--     but every restricted column is NULL - so `state = 'idle' AND xact_start IS
--     NULL` reads TRUE for a backend it cannot see at all. Absence of evidence
--     looks exactly like evidence of absence.
--   * the fixture owner is NOINHERIT, so pg_monitor granted to it is inert.
--   * PostgreSQL 16 refused a WITH INHERIT TRUE grant here (inherit_option
--     recorded false), and SET ROLE is illegal inside a SECURITY DEFINER function.
-- Therefore the verifier is its own INHERIT role: it inherits only pg_monitor,
-- owns nothing protected, and owns the verification function. The workload role
-- cannot execute it.
DO $verifier$
DECLARE
  v text := '{{schema}}_verifier';
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v) THEN
    EXECUTE format('CREATE ROLE %I NOLOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS', v);
  END IF;
  EXECUTE format('ALTER ROLE %I INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOLOGIN', v);
END
$verifier$;
GRANT pg_monitor TO {{schema}}_verifier;
GRANT USAGE, CREATE ON SCHEMA {{schema}} TO {{schema}}_verifier;

SET ROLE {{schema}}_verifier;

CREATE FUNCTION {{schema}}.terminal_evidence(p_pid integer)
  RETURNS TABLE (present boolean, visible boolean, state text, xact_open boolean, observed_at timestamptz)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  -- `visible` separates "the backend is gone" from "I am not allowed to look".
  -- A caller must require visible = true before treating any state as terminal.
  SELECT a.pid IS NOT NULL AS present,
         (a.pid IS NOT NULL AND a.state IS NOT NULL) AS visible,
         a.state AS state,
         (a.xact_start IS NOT NULL) AS xact_open,
         clock_timestamp() AS observed_at
    FROM (SELECT 1) d
    LEFT JOIN pg_stat_activity a ON a.pid = p_pid
$fn$;

RESET ROLE;

REVOKE ALL ON FUNCTION {{schema}}.terminal_evidence(integer) FROM PUBLIC;
-- Verification is a privileged observation: the executed workload must not be
-- able to run it, let alone fake a terminal.
GRANT EXECUTE ON FUNCTION {{schema}}.terminal_evidence(integer) TO {{owner}};

-- (installation complete)
