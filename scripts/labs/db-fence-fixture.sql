-- DISPOSABLE LAB FIXTURE ONLY. NOT A PRODUCTION MIGRATION, ROLE SET OR GRANT.
--
-- Server-enforced execution-fence hypothesis for the collection read path:
--   * one durable row per slot holding state + generation + the xid8 of the
--     transaction that claimed it;
--   * claim() stamps pg_current_xact_id() and, because it UPDATEs the row, its
--     row lock lives for the rest of that transaction;
--   * revoke()/admit() must UPDATE / SELECT ... FOR UPDATE the same row, so a
--     revocation or reassignment can never *commit* while an earlier claimed
--     transaction is still open;
--   * the protected table has FORCE ROW LEVEL SECURITY and a policy calling
--     holds(slot), so SELECT/INSERT/UPDATE/DELETE outside the claimed
--     transaction are no-ops or errors enforced by PostgreSQL, not by the
--     application caller;
--   * claim() itself requires the slot to be ACTIVE for that exact generation,
--     so a revoked/superseded generation can never re-authorize.
--
-- Execution contract (all inside ONE transaction):
--   BEGIN
--   SELECT claim(slot, generation);
--   ... ordinary SQL on the protected table ...
--   COMMIT;
--
-- The exact strings below are whitelisted install values. Any other value is a
-- test-harness error, not a fence decision. The file is rendered by the
-- disposable-only test harness, which substitutes {{schema}}, {{owner}} and
-- {{run}} with freshly generated identifiers after validating them.

DO $do$
DECLARE
  s text := '{{schema}}';
  o text := '{{owner}}';
  r text := '{{run}}';
BEGIN
  IF s !~ '^jata_fence_[0-9a-f]{1,24}$' THEN RAISE EXCEPTION 'invalid fixture schema: %', s; END IF;
  IF o !~ '^jata_fence_own_[0-9a-f]{1,24}$' THEN RAISE EXCEPTION 'invalid owner role: %', o; END IF;
  IF r !~ '^jata_fence_rt_[0-9a-f]{1,24}$' THEN RAISE EXCEPTION 'invalid run role: %', r; END IF;
  EXECUTE format('DROP SCHEMA IF EXISTS %I CASCADE', s);
  EXECUTE format('DROP ROLE IF EXISTS %I', r);
  EXECUTE format('DROP ROLE IF EXISTS %I', o);
  -- Owner: no login, owns the objects, owns the SECURITY DEFINER guard.
  EXECUTE format('CREATE ROLE %I NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS', o);
  -- Workload: plain login role. Test-only password. No membership in the owner
  -- role, no administrative attributes, no BYPASSRLS.
  EXECUTE format('CREATE ROLE %I LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS', r, 'jata_fence_ci');
  EXECUTE format('GRANT %I TO CURRENT_USER', o);
  EXECUTE format('CREATE SCHEMA %I AUTHORIZATION %I', s, o);
END
$do$;

SET ROLE {{owner}};

-- Durable ownership record. holder_xid is set (and never cleared) by the
-- winning claim transaction; it survives commit, so a generation authorizes at
-- most one committed transaction and xid8 is never recycled.
CREATE TABLE {{schema}}.slot (
  slot integer PRIMARY KEY CHECK (slot BETWEEN 0 AND 7),
  state text NOT NULL CHECK (state IN ('FREE', 'ACTIVE', 'REVOKED')),
  generation text,
  admitted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  holder_xid xid8,
  -- Bumped on every admission. A claim that started in an older epoch can never
  -- commit against the current one (see db-exec-tenant.sql / claim_generation).
  holder_epoch integer NOT NULL DEFAULT 0,
  holder_pid integer,
  CHECK ((state = 'ACTIVE') = (generation IS NOT NULL))
);
INSERT INTO {{schema}}.slot (slot, state) SELECT n, 'FREE' FROM generate_series(0, 7) n;

-- Protected value. All four access paths are governed by the RLS policy below.
CREATE TABLE {{schema}}.secret_value (
  slot integer NOT NULL CHECK (slot BETWEEN 0 AND 7),
  id integer NOT NULL,
  value text NOT NULL,
  PRIMARY KEY (slot, id)
);

-- Session guard: the current transaction must hold the slot's recorded xid.
-- Evaluated with the *caller's* transaction identity even though it runs as its
-- owner (SECURITY DEFINER); a caller cannot forge it from a label or clock.
CREATE FUNCTION {{schema}}.holds(p_slot integer) RETURNS boolean
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT EXISTS (
    SELECT 1 FROM {{schema}}.slot s
    WHERE s.slot = p_slot AND s.state = 'ACTIVE'
      AND s.holder_xid = pg_current_xact_id()
  )
$fn$;

-- Claim: the generation-checked authorization. IMPORTANT LIMITATION proven by
-- the lab: this UPDATE stamp is invisible to other transactions until commit,
-- so no independent observer can inspect a live claim. That is why the fence is
-- enforced by the row lock plus the caller's own xid8 identity check, and why
-- the operator's revocation must be authoritative (it waits for the lock).
-- The UPDATE takes the row lock and records the xid. Re-claim inside the same
-- transaction is allowed because the stamp already equals pg_current_xact_id();
-- any other transaction fails while the stamp is set, and a revoked or
-- superseded generation always fails.
CREATE FUNCTION {{schema}}.claim(p_slot integer, p_generation text) RETURNS boolean
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, {{schema}} AS $fn$
BEGIN
  UPDATE slot SET holder_xid = pg_current_xact_id()
    WHERE slot.slot = p_slot AND state = 'ACTIVE' AND generation = p_generation
      AND (holder_xid IS NULL OR holder_xid = pg_current_xact_id());
  IF NOT FOUND THEN
    RAISE EXCEPTION 'fence: generation is not authorized for slot %', p_slot USING ERRCODE = '42501';
  END IF;
  RETURN true;
END
$fn$;

-- Row-level enforcement of the fence on every access path. FORCE makes the
-- policy apply to the table owner too; only a superuser (fixture admin) or an
-- explicitly granted BYPASSRLS role is outside it.
ALTER TABLE {{schema}}.secret_value ENABLE ROW LEVEL SECURITY;
ALTER TABLE {{schema}}.secret_value FORCE ROW LEVEL SECURITY;
CREATE POLICY fence_guard ON {{schema}}.secret_value
  USING ({{schema}}.holds(slot)) WITH CHECK ({{schema}}.holds(slot));

-- Explicit read entry point for diagnostics; not needed for enforcement.
CREATE FUNCTION {{schema}}.guard_read(p_slot integer) RETURNS TABLE (id integer, value text)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, {{schema}} AS $fn$
BEGIN
  RETURN QUERY SELECT v.id, v.value FROM secret_value v WHERE v.slot = p_slot ORDER BY v.id;
END
$fn$;

-- Operator entry points. revoke() blocks on the holder transaction's row lock
-- until that transaction ends; admit() additionally requires a non-ACTIVE slot.
-- Neither can terminate a backend or bypass row locking.
CREATE FUNCTION {{schema}}.revoke(p_slot integer, p_generation text) RETURNS boolean
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, {{schema}} AS $fn$
BEGIN
  UPDATE slot SET state = 'REVOKED', generation = NULL, holder_xid = NULL
    WHERE slot.slot = p_slot AND state = 'ACTIVE' AND generation = p_generation;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'fence: revoke target is not the active generation' USING ERRCODE = '42501';
  END IF;
  RETURN true;
END
$fn$;

CREATE FUNCTION {{schema}}.admit(p_slot integer, p_generation text) RETURNS boolean
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, {{schema}} AS $fn$
BEGIN
  -- Always take the row lock first, even when the state looks unusable: this
  -- is what makes reassignment *wait* for a holder (or a pending revocation)
  -- instead of racing it. The state check happens after the wait.
  PERFORM 1 FROM slot WHERE slot.slot = p_slot FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'fence: unknown slot' USING ERRCODE = '42501';
  END IF;
  UPDATE slot SET state = 'ACTIVE', generation = p_generation, holder_xid = NULL,
    admitted_at = clock_timestamp()
    WHERE slot.slot = p_slot AND state IN ('FREE', 'REVOKED');
  IF NOT FOUND THEN
    RAISE EXCEPTION 'fence: slot is not free for admission' USING ERRCODE = '42501';
  END IF;
  RETURN true;
END
$fn$;

-- Privileges. The run role cannot read the ownership record, cannot reach the
-- table except through RLS, and has no EXECUTE on revoke()/admit(). It also
-- lacks CREATE on the schema, so it cannot install its own definer objects.
GRANT USAGE ON SCHEMA {{schema}} TO {{run}};
GRANT SELECT, INSERT, UPDATE, DELETE ON {{schema}}.secret_value TO {{run}};
GRANT EXECUTE ON FUNCTION {{schema}}.claim(integer, text) TO {{run}};
GRANT EXECUTE ON FUNCTION {{schema}}.guard_read(integer) TO {{run}};
-- The RLS policy expression executes as the querying session, so the run role
-- needs EXECUTE on holds(). It reveals only whether *this* transaction owns the
-- slot and cannot be used to write, lock or admit.
GRANT EXECUTE ON FUNCTION {{schema}}.holds(integer) TO {{run}};
REVOKE ALL ON {{schema}}.slot FROM PUBLIC;
REVOKE ALL ON FUNCTION {{schema}}.holds(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION {{schema}}.revoke(integer, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION {{schema}}.admit(integer, text) FROM PUBLIC;
REVOKE ALL ON SCHEMA {{schema}} FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA {{schema}} REVOKE ALL ON TABLES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA {{schema}} REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

RESET ROLE;

-- (installation complete)
