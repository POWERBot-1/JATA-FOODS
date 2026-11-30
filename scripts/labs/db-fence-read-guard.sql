-- DISPOSABLE LAB FIXTURE ONLY. NOT A PRODUCTION MIGRATION, ROLE SET OR GRANT.
--
-- Read/write authorization hardening layered on scripts/labs/db-fence-fixture.sql.
-- The base fixture already proves the transaction-scoped write fence; this file
-- is applied *after* it in the same isolated schema and answers a different
-- question: can every protected read also fail explicitly instead of silently
-- returning an authorization-filtered empty result?
--
-- Proven limitation this file responds to (see probes in the PR evidence):
--   * bare SELECT outside a claim returned 0 rows and SQLSTATE 00000, so the
--     caller could not distinguish "no rows" from "not authorized";
--   * an RLS policy cannot raise when the caller's snapshot contains no row at
--     all: the policy expression is simply never evaluated;
--   * the workload role CAN set a custom GUC, so any transaction-local setting
--     is forgeable and must never be the authorization check.
--
-- Mechanism: revoke all direct table privileges from the workload role and
-- expose only SECURITY DEFINER entry points that (1) assert generation ownership
-- with an explicit RAISE, then (2) read or write the base table. Authorization is
-- the holder's transaction identity (xid8), which no caller can forge.
--
-- The base fixture is left byte-for-byte intact so the proven fence stays the
-- regression gate. This file only *adds* the restricted surface and *removes*
-- the workload role's direct access.

DO $do$
DECLARE
  s text := '{{schema}}';
  o text := '{{owner}}';
  r text := '{{run}}';
BEGIN
  IF s !~ '^jata_fence_[0-9a-f]{1,24}$' THEN RAISE EXCEPTION 'invalid fixture schema: %', s; END IF;
  IF o !~ '^jata_fence_own_[0-9a-f]{1,24}$' THEN RAISE EXCEPTION 'invalid owner role: %', o; END IF;
  IF r !~ '^jata_fence_rt_[0-9a-f]{1,24}$' THEN RAISE EXCEPTION 'invalid run role: %', r; END IF;
  -- Refuse to layer on anything that is not the proven base fixture.
  IF to_regclass(format('%I.slot', s)) IS NULL THEN
    RAISE EXCEPTION 'base fence fixture missing: install db-fence-fixture.sql first';
  END IF;
END
$do$;

SET ROLE {{owner}};

-- The authorization assertion. SECURITY DEFINER + pinned search_path means the
-- lookup always targets the real slot table, not a caller-supplied shadow; the
-- comparison is against the caller's own transaction identity, so a GUC, label,
-- clock value or generation string cannot satisfy it.
CREATE FUNCTION {{schema}}.assert_holds(p_slot integer) RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog, {{schema}} AS $fn$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM {{schema}}.slot s
     WHERE s.slot = p_slot AND s.state = 'ACTIVE'
       AND s.holder_xid = pg_current_xact_id()
  ) THEN
    RAISE EXCEPTION 'fence: slot % is not authorized for this transaction', p_slot
      USING ERRCODE = '42501';
  END IF;
END
$fn$;

-- Controlled read entry point. Raises before touching the table, so an
-- unauthorized read is an explicit error rather than an empty result.
CREATE FUNCTION {{schema}}.read_secret(p_slot integer) RETURNS TABLE (id integer, value text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog, {{schema}} AS $fn$
BEGIN
  PERFORM {{schema}}.assert_holds(p_slot);
  RETURN QUERY
    SELECT v.id, v.value FROM {{schema}}.secret_value v WHERE v.slot = p_slot ORDER BY v.id;
END
$fn$;

-- Controlled write entry point carrying the same assertion, so writes do not
-- depend on the RLS policy alone (defence in depth: the policy stays in place).
CREATE FUNCTION {{schema}}.write_secret(p_slot integer, p_id integer, p_value text) RETURNS integer
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog, {{schema}} AS $fn$
DECLARE
  affected integer;
BEGIN
  PERFORM {{schema}}.assert_holds(p_slot);
  INSERT INTO {{schema}}.secret_value (slot, id, value) VALUES (p_slot, p_id, p_value)
    ON CONFLICT (slot, id) DO UPDATE SET value = EXCLUDED.value;
  GET DIAGNOSTICS affected = ROW_COUNT;
  RETURN affected;
END
$fn$;

-- Read-only view over the controlled reader. Kept as an experiment: a view that
-- calls a rising SECURITY DEFINER function must fail, not filter.
CREATE VIEW {{schema}}.v_read_secret AS
  SELECT r.id, r.value FROM {{schema}}.read_secret(0) r;

-- Privilege model: no direct table access for the workload role at all. The
-- base fixture's grant is revoked here; only the asserting entry points remain.
REVOKE ALL ON {{schema}}.secret_value FROM {{run}};
-- guard_read() from the base fixture returns rows filtered by the RLS policy and
-- therefore re-opens the silent-empty-read gap; it is withdrawn so there is
-- exactly one read path. The base fixture only granted EXECUTE to the workload
-- role and never revoked PostgreSQL's default PUBLIC EXECUTE, so revoking from
-- the role alone is not enough - PUBLIC must lose it too.
REVOKE ALL ON FUNCTION {{schema}}.guard_read(integer) FROM {{run}};
REVOKE ALL ON FUNCTION {{schema}}.guard_read(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION {{schema}}.assert_holds(integer) TO {{run}};
GRANT EXECUTE ON FUNCTION {{schema}}.read_secret(integer) TO {{run}};
GRANT EXECUTE ON FUNCTION {{schema}}.write_secret(integer, integer, text) TO {{run}};
GRANT SELECT ON {{schema}}.v_read_secret TO {{run}};
REVOKE ALL ON FUNCTION {{schema}}.assert_holds(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION {{schema}}.read_secret(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION {{schema}}.write_secret(integer, integer, text) FROM PUBLIC;
REVOKE ALL ON SCHEMA {{schema}} FROM PUBLIC;

RESET ROLE;

-- (read-authorization hardening complete)
