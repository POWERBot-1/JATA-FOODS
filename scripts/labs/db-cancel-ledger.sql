-- DISPOSABLE LAB FIXTURE ONLY. NOT A PRODUCTION MIGRATION, ROLE SET OR GRANT.
--
-- Operation-specific cancellation ledger for the terminal-proof experiment.
-- Installed in its own isolated schema on the disposable CI database.
--
-- Why this exists: PostgreSQL's CancelRequest packet carries only
-- (backend PID, 32-bit cancel key) - postmaster.c processCancelRequest() - and
-- the server sends no reply whatsoever, so "cancel delivered" is not knowable
-- by the client. The ledger therefore separates every state a caller could
-- confuse and makes the illegal transition REUSE_ELIGIBLE <- CANCEL_REQUESTED
-- impossible to record, rather than merely discouraged in prose.
--
-- Legal transitions (enforced by trigger, not convention):
--   CREATED            -> ADMITTED
--   ADMITTED           -> EXECUTING | ABANDONED
--   EXECUTING          -> COMPLETED | INTERRUPTED | FAILED
--   INTERRUPTED        -> TRANSACTION_ABORTED | QUARANTINED
--   COMPLETED          -> REUSE_ELIGIBLE | QUARANTINED
--   FAILED             -> QUARANTINED | ABANDONED
--   TRANSACTION_ABORTED-> QUARANTINED | REUSE_ELIGIBLE
--   CANCEL_REQUESTED   -> CANCEL_DELIVERY_UNKNOWN | QUARANTINED
--   CANCEL_DELIVERY_UNKNOWN -> QUARANTINED
--   QUARANTINED        -> RETIRED            (only with verified termination evidence)
--   ABANDONED, RETIRED, REUSE_ELIGIBLE are terminal.
--
-- Deliberate omissions:
--   * There is no path from CANCEL_REQUESTED or CANCEL_DELIVERY_UNKNOWN to
--     REUSE_ELIGIBLE. A queued cancellation can never authorize reuse.
--   * QUARANTINED -> RETIRED requires a non-null termination_evidence that is a
--     server-observed fact; the trigger rejects an empty or self-asserted value.
--   * No time-based transition exists. Elapsed time is never evidence.

DO $do$
DECLARE
  s text := '{{schema}}';
BEGIN
  IF s !~ '^jata_cancel_[0-9a-f]{1,24}$' THEN
    RAISE EXCEPTION 'invalid cancellation-lab schema: %', s;
  END IF;
  EXECUTE format('DROP SCHEMA IF EXISTS %I CASCADE', s);
  EXECUTE format('CREATE SCHEMA %I', s);
END
$do$;

CREATE TABLE {{schema}}.operation (
  operation_id   text PRIMARY KEY CHECK (operation_id ~ '^[0-9a-f]{32}$'),
  worker_id      text NOT NULL,
  generation     text NOT NULL CHECK (generation ~ '^[0-9a-f]{32}$'),
  -- Backend identity as the client can actually observe it. pid alone is not an
  -- identity (the OS recycles it), so the client-reported secret key and the
  -- server's backend_start are recorded alongside it. backend_start is the only
  -- value here that comes from the server.
  backend_pid    integer,
  backend_key    integer,
  backend_start  timestamptz,
  state          text NOT NULL CHECK (state IN (
                   'CREATED','ADMITTED','EXECUTING','CANCEL_REQUESTED',
                   'CANCEL_DELIVERY_UNKNOWN','INTERRUPTED','TRANSACTION_ABORTED',
                   'COMPLETED','FAILED','ABANDONED','QUARANTINED','RETIRED',
                   'REUSE_ELIGIBLE')),
  -- Evidence columns are separate on purpose: one fact never stands in for another.
  cancel_attempts        integer NOT NULL DEFAULT 0 CHECK (cancel_attempts >= 0),
  cancel_dispatched_at   timestamptz,
  cancel_socket_closed   boolean NOT NULL DEFAULT false,  -- NOT an acknowledgment
  interrupted_sqlstate   text,
  termination_evidence   text,
  quarantine_reason      text,
  retired_at             timestamptz,
  reuse_verified_by      text,
  created_at     timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at     timestamptz NOT NULL DEFAULT clock_timestamp()
);

-- The transition guard. Every write goes through it, so an illegal state change
-- fails loudly instead of silently recording a false assurance.
CREATE FUNCTION {{schema}}.enforce_transition() RETURNS trigger
  LANGUAGE plpgsql AS $fn$
DECLARE
  allowed text[];
BEGIN
  IF NEW.state = OLD.state THEN
    NEW.updated_at := clock_timestamp();
    RETURN NEW;
  END IF;

  allowed := CASE OLD.state
    WHEN 'CREATED'               THEN ARRAY['ADMITTED']
    WHEN 'ADMITTED'              THEN ARRAY['EXECUTING','ABANDONED']
    WHEN 'EXECUTING'             THEN ARRAY['COMPLETED','INTERRUPTED','FAILED',
                                             'CANCEL_REQUESTED','ABANDONED','QUARANTINED']
    WHEN 'CANCEL_REQUESTED'      THEN ARRAY['CANCEL_DELIVERY_UNKNOWN','QUARANTINED']
    WHEN 'CANCEL_DELIVERY_UNKNOWN' THEN ARRAY['QUARANTINED']
    WHEN 'INTERRUPTED'           THEN ARRAY['TRANSACTION_ABORTED','QUARANTINED']
    WHEN 'TRANSACTION_ABORTED'   THEN ARRAY['QUARANTINED','REUSE_ELIGIBLE']
    WHEN 'COMPLETED'             THEN ARRAY['REUSE_ELIGIBLE','QUARANTINED']
    WHEN 'FAILED'                THEN ARRAY['QUARANTINED','ABANDONED']
    WHEN 'QUARANTINED'           THEN ARRAY['RETIRED']
    WHEN 'ABANDONED'             THEN ARRAY[]::text[]
    WHEN 'RETIRED'               THEN ARRAY[]::text[]
    WHEN 'REUSE_ELIGIBLE'        THEN ARRAY[]::text[]
    ELSE ARRAY[]::text[]
  END;

  IF NOT (NEW.state = ANY (allowed)) THEN
    RAISE EXCEPTION 'cancel-ledger: illegal transition % -> % for operation %',
      OLD.state, NEW.state, OLD.operation_id USING ERRCODE = '23514';
  END IF;

  -- Reuse may never be authorized by a queued or unacknowledged cancellation:
  -- once a cancel was dispatched for this operation, no transition to
  -- REUSE_ELIGIBLE is legal, whatever the operation's own outcome looks like.
  IF NEW.state = 'REUSE_ELIGIBLE' AND OLD.cancel_attempts > 0 THEN
    RAISE EXCEPTION 'cancel-ledger: cancellation exposure blocks reuse for operation %',
      OLD.operation_id USING ERRCODE = '23514';
  END IF;

  -- RETIRED needs a server-observed termination fact, not a client assertion.
  IF NEW.state = 'RETIRED' THEN
    IF NEW.termination_evidence IS NULL
       OR NEW.termination_evidence !~ '^(pg_terminate_backend:true;pid_absent:[0-9]+ms)$' THEN
      RAISE EXCEPTION 'cancel-ledger: retirement requires verified termination evidence, got %',
        coalesce(NEW.termination_evidence, '<null>') USING ERRCODE = '23514';
    END IF;
    NEW.retired_at := clock_timestamp();
  END IF;

  -- QUARANTINED must always carry a reason, and never a timestamp-based one.
  IF NEW.state = 'QUARANTINED' AND coalesce(NEW.quarantine_reason, '') = '' THEN
    RAISE EXCEPTION 'cancel-ledger: quarantine requires a reason' USING ERRCODE = '23514';
  END IF;

  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END
$fn$;

CREATE TRIGGER operation_transition
  BEFORE UPDATE ON {{schema}}.operation
  FOR EACH ROW EXECUTE FUNCTION {{schema}}.enforce_transition();

-- Backend-level cancellation exposure.
--
-- This table exists because a per-operation counter cannot express the defect
-- this lab demonstrates: operation B is interrupted by a cancel issued for
-- operation A, so B's own cancel_attempts stays 0 while its backend is exposed.
-- Exposure is therefore a property of the *backend*, recorded once, and it is
-- permanent for the life of that backend.
CREATE TABLE {{schema}}.backend_exposure (
  backend_pid    integer NOT NULL,
  backend_start  timestamptz NOT NULL,
  -- The operation whose cancellation created the exposure (may differ from the
  -- operation that actually received the interrupt).
  source_operation_id text,
  exposed_at     timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (backend_pid, backend_start)
);

-- Helper: is this backend allowed to serve new work? Only a backend whose latest
-- operation reached REUSE_ELIGIBLE may be reused; everything else is refused.
CREATE FUNCTION {{schema}}.backend_reusable(p_pid integer, p_start timestamptz)
  RETURNS boolean LANGUAGE sql STABLE AS $fn$
  SELECT CASE
    -- Any recorded cancellation exposure permanently poisons this backend.
    WHEN EXISTS (SELECT 1 FROM {{schema}}.backend_exposure e
                  WHERE e.backend_pid = p_pid AND e.backend_start = p_start)
      THEN false
    ELSE coalesce((
      SELECT o.state = 'REUSE_ELIGIBLE'
        FROM {{schema}}.operation o
       WHERE o.backend_pid = p_pid AND o.backend_start = p_start
       ORDER BY o.updated_at DESC LIMIT 1
    ), false)
  END
$fn$;

-- Record exposure. Deliberately has no delete/clear counterpart in this fixture:
-- there is no statement that makes a backend reusable again.
CREATE FUNCTION {{schema}}.record_exposure(p_pid integer, p_start timestamptz, p_source text)
  RETURNS void LANGUAGE sql AS $fn$
  INSERT INTO {{schema}}.backend_exposure (backend_pid, backend_start, source_operation_id)
  VALUES (p_pid, p_start, p_source)
  ON CONFLICT (backend_pid, backend_start) DO NOTHING
$fn$;

-- A backend is reusable only if it has no unresolved exposure at all. Any
-- operation on it that is not REUSE_ELIGIBLE poisons the whole backend.
CREATE FUNCTION {{schema}}.backend_blocked_reason(p_pid integer, p_start timestamptz)
  RETURNS text LANGUAGE sql STABLE AS $fn$
  SELECT CASE
    WHEN EXISTS (SELECT 1 FROM {{schema}}.backend_exposure e
                  WHERE e.backend_pid = p_pid AND e.backend_start = p_start)
      THEN 'EXPOSED'
    ELSE (
      SELECT o.state
        FROM {{schema}}.operation o
       WHERE o.backend_pid = p_pid AND o.backend_start = p_start
         AND o.state <> 'REUSE_ELIGIBLE'
       ORDER BY o.updated_at DESC LIMIT 1
    )
  END
$fn$;
