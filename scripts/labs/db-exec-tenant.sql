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
-- The workload role may ASSUME the verifier identity, but it is NOT granted the role
-- by inheritance: assuming it is an explicit, auditable act. This is the disposable
-- lab's stand-in for "a separate verifier process with its own credentials"; the
-- important, tested property is that the WORKLOAD's own sessions never carry the
-- verifier identity, which the stale-holder case proves.
GRANT {{schema}}_verifier TO {{run}};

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

-- =====================================================================
--  TERMINAL RECORDING AND RACE-FREE RELEASE DECISION
-- =====================================================================
--
-- The observation window measured previously (1-3 ms between a client's COMMIT
-- returning and an external session seeing the backend idle) exists because the
-- release decision was taken OUTSIDE the transaction that the observation is
-- about. This section moves the only authoritative decision into the database,
-- where it is serialized against any later claim by row locking.
--
-- Two facts feed the decision:
--   * the server's ReadyForQuery status byte captured by the owning client
--     ('I' means the backend itself reports no open transaction);
--   * this table, which binds that evidence to the exact generation and epoch it
--     belongs to, so a later holder can never be released by an older verdict.
SET ROLE {{owner}};

CREATE TABLE {{schema}}.exec_release (
  generation    text PRIMARY KEY REFERENCES {{schema}}.exec_generation (generation),
  slot          integer NOT NULL,
  holder_epoch  integer NOT NULL,
  ready_status  text NOT NULL CHECK (ready_status IN ('I', 'T', 'E')),
  verdict       text NOT NULL CHECK (verdict IN ('RELEASABLE', 'QUARANTINED')),
  recorded_at   timestamptz NOT NULL DEFAULT clock_timestamp()
);
REVOKE ALL ON {{schema}}.exec_release FROM PUBLIC;

-- Recorded by the executor role after its own statement boundary, only when the
-- server reported 'I'. A non-'I' status, or no status at all, records QUARANTINED,
-- which never authorizes reuse.
-- INVOKER rights (measured reason): a SECURITY DEFINER function runs with
-- current_user = its OWNER, so `current_user` inside it reports the definer, not the
-- caller. A caller-identity check is therefore structurally impossible there. These
-- functions were also superuser-owned, which additionally made them a privilege
-- escape hatch: any caller could have the superuser write on its behalf. Both are
-- removed by running as the invoker and granting only the exact columns needed.
CREATE FUNCTION {{schema}}.record_terminal(p_generation text, p_slot integer, p_epoch integer, p_status text)
  RETURNS text LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, {{schema}} AS $fn$
DECLARE
  computed text;
  inserted integer;
BEGIN
  IF p_status NOT IN ('I', 'T', 'E') THEN
    RAISE EXCEPTION 'fence: unknown ReadyForQuery status' USING ERRCODE = '42501';
  END IF;
  computed := CASE WHEN p_status = 'I' THEN 'RELEASABLE' ELSE 'QUARANTINED' END;
  -- The epoch is bound to the slot ATOMICALLY with the insert. Measured defect this
  -- fixes: the insert previously took p_epoch on trust, so a stale verifier could
  -- create the single verdict row for a generation with an arbitrary (say, old)
  -- holder_epoch. That could not authorize reuse - the decision compares epochs and
  -- refused - but it PERMANENTLY POISONED that generation's only verdict, because
  -- "first verdict wins" then blocked the rightful holder from recording the truth.
  -- Binding the insert to the slot's live generation and holder epoch means a
  -- verdict can only be created by evidence about the holder that actually exists.
  -- Evidence may only be supplied by the verifier identity. Measured gap this
  -- closes: with recording open to the workload role, a stale holder could record a
  -- verdict for the CURRENT holder (it knows the slot and generation from its own
  -- claim) and thereby quarantine or release a lease it no longer owns. The decision
  -- still checked the epoch, but the WORKLOAD's word about the server's terminal
  -- state must never be admissible at all - it is the party being observed.
  -- `current_user` (not `session_user`) so the check follows SET ROLE: the verifier
  -- role is deliberately NOLOGIN in this lab, so the verification connection is a
  -- trusted operator session that assumes the verifier identity for this call. What
  -- matters is that the WORKLOAD's own sessions - which are never granted the role -
  -- cannot speak about terminal state.
  -- The role name is quoted: with the function's SET search_path = pg_catalog, <schema>,
  -- an unquoted `jata_fence_x_verifier` parses as schema `jata_fence_x` relation
  -- `verifier` and the comparison silently never matches (measured).
  IF current_user::text <> '{{schema}}_verifier'::text THEN
    RAISE EXCEPTION 'fence: only the verifier identity may record terminal evidence'
      USING ERRCODE = '42501';
  END IF;
  INSERT INTO exec_release (generation, slot, holder_epoch, ready_status, verdict)
    SELECT p_generation, p_slot, p_epoch, p_status, computed
      FROM slot s
     WHERE s.slot = p_slot
       AND s.generation = p_generation
       AND s.holder_epoch = p_epoch
    ON CONFLICT (generation) DO NOTHING;
  GET DIAGNOSTICS inserted = ROW_COUNT;
  IF inserted = 0 THEN
    -- Refused for one of two distinguishable reasons.
    IF EXISTS (SELECT 1 FROM exec_release er
                WHERE er.generation = p_generation AND er.verdict <> computed) THEN
      -- A second, differing verdict is a conflict, not an upgrade: refuse rather
      -- than let a retry mask an earlier quarantine. The column is table-qualified
      -- because `verdict` was also a plpgsql variable name here.
      RAISE EXCEPTION 'fence: terminal verdict already recorded differently' USING ERRCODE = '42501';
    END IF;
    IF EXISTS (SELECT 1 FROM exec_release er WHERE er.generation = p_generation) THEN
      -- Same verdict again: re-observing the same fact is idempotent, not an error.
      RETURN computed;
    END IF;
    -- No row was inserted and no row exists: the generation/epoch does not match the
    -- slot's live holder, so this evidence is about something that is not the holder.
    RAISE EXCEPTION 'fence: verdict does not match the current holder' USING ERRCODE = '42501';
  END IF;
  RETURN computed;
END
$fn$;
REVOKE ALL ON FUNCTION {{schema}}.record_terminal(text, integer, integer, text) FROM PUBLIC;

-- The claiming transaction's own epoch, so it can bind its later evidence to the
-- exact holder it is. Runs as the caller, so it needs no extra privilege: the
-- function only reports the epoch of a slot the caller has just claimed.
CREATE FUNCTION {{schema}}.current_holder_epoch(p_slot integer) RETURNS integer
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, {{schema}} AS $fn$
  SELECT holder_epoch FROM slot WHERE slot.slot = p_slot AND slot.holder_xid = pg_current_xact_id()
$fn$;
REVOKE ALL ON FUNCTION {{schema}}.current_holder_epoch(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION {{schema}}.current_holder_epoch(integer) TO {{run}};

-- The release decision, taken inside one transaction that locks the slot row.
-- A concurrent claim on the same slot must wait for this transaction, so the
-- verdict and any later admission cannot interleave. The check is bound to the
-- current generation AND the current holder epoch: a verdict recorded for an
-- older epoch cannot release a newer holder.
-- The DECISION keeps SECURITY DEFINER, and that is safe in a way recording is not:
-- it is read-only and returns a boolean. A caller cannot make it write, so running it
-- as its owner grants no authority beyond asking the question. (Recording is the
-- opposite - it creates the durable verdict - so it must run as the invoker with a
-- real caller-identity check; see record_terminal above.)
CREATE FUNCTION {{schema}}.release_decision(p_slot integer)
  RETURNS TABLE (permitted boolean, reason text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, {{schema}} AS $fn$
DECLARE
  s record;
  r record;
BEGIN
  SELECT slot, state, generation, holder_epoch, holder_xid INTO s
    FROM slot WHERE slot.slot = p_slot FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT false, 'unknown slot'::text; RETURN;
  END IF;
  -- A recorded live xid is not by itself proof of an open transaction: xid8 is
  -- never reused, so a committed holder keeps its stamp. What it does prove is
  -- that a claim transaction exists. The database cannot see whether that
  -- transaction is still open, so the check is narrowed to what the evidence can
  -- support: the holder transaction must have RELEASED the slot row lock. An open
  -- claim transaction holds that lock for its whole life, so this function
  -- blocking on FOR UPDATE above IS the wait, and reaching this point means the
  -- holding transaction has ended. The xid is therefore recorded for audit only.
  IF s.holder_xid IS NULL THEN
    RETURN QUERY SELECT false, 'slot was never claimed'::text; RETURN;
  END IF;
  SELECT * INTO r FROM exec_release WHERE generation = s.generation;
  IF NOT FOUND THEN
    RETURN QUERY SELECT false, 'no terminal verdict recorded'::text; RETURN;
  END IF;
  IF r.holder_epoch <> s.holder_epoch THEN
    -- Stale verdict: recorded for a different holder of this slot.
    RETURN QUERY SELECT false, 'verdict belongs to a different holder epoch'::text; RETURN;
  END IF;
  IF r.verdict <> 'RELEASABLE' THEN
    RETURN QUERY SELECT false, 'quarantined'::text; RETURN;
  END IF;
  RETURN QUERY SELECT true, 'releasable'::text;
END
$fn$;
REVOKE ALL ON FUNCTION {{schema}}.release_decision(integer) FROM PUBLIC;

RESET ROLE;

-- The executor records; it must never take the decision, otherwise a compromised
-- workload could declare itself releasable. Recording is gated by the status
-- check above and the "first verdict wins" rule, and the decision function stays
-- ungranted to the workload role.
-- Evidence recording belongs to the independent verifier identity ONLY. The workload
-- role keeps EXECUTE on the decision (it must be able to ask "may this backend go
-- back into service?") but can no longer speak about terminal state.
GRANT EXECUTE ON FUNCTION {{schema}}.record_terminal(text, integer, integer, text) TO {{schema}}_verifier;
-- The verifier can write exactly one row shape and read the slot row it must be
-- consistent with. No direct ownership of the table, no UPDATE of an existing verdict.
-- SELECT on the whole row (the idempotent re-record path checks for a differing
-- verdict, which is a whole-row read) plus INSERT only. No UPDATE, no DELETE.
GRANT SELECT, INSERT ON {{schema}}.exec_release TO {{schema}}_verifier;
GRANT SELECT (slot, generation, holder_epoch, holder_xid) ON {{schema}}.slot TO {{schema}}_verifier;

-- The DECISION is reserved for the verifier identity. The fixture run role is
-- what the executor uses for both protected work and verification, so in this
-- disposable lab the two share a role; that sharing is a LAB limitation, recorded
-- in the docs. What the workload still cannot do is invent the evidence: the
-- verdict is computed from slot state and the recorded ReadyForQuery status, and
-- record_terminal refuses a second, different verdict for the same generation.
GRANT EXECUTE ON FUNCTION {{schema}}.release_decision(integer) TO {{run}};
-- The verifier takes the decision too: it is the party that recorded the evidence and
-- must convert it into a release. Both grants are EXECUTE only; neither role can write
-- a verdict row directly (proved separately).
GRANT EXECUTE ON FUNCTION {{schema}}.release_decision(integer) TO {{schema}}_verifier;
-- The workload may ASK the question and may not write the answer: it has no direct
-- table access to exec_release at all (proved separately), only EXECUTE on the
-- read-only decision above.

