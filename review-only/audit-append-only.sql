-- REVIEW ONLY: not a Prisma migration, not authorization to apply to any persistent database.
-- This guard is exercised only after the regular suite on a disposable CI database.
-- Deployment requires migration/role/retention review and explicit owner approval.
BEGIN;
CREATE FUNCTION public.jata_reject_audit_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'AuditEvent is append-only' USING ERRCODE = '42501';
END;
$$;
CREATE TRIGGER jata_audit_no_update_delete
BEFORE UPDATE OR DELETE ON public."AuditEvent"
FOR EACH ROW EXECUTE FUNCTION public.jata_reject_audit_mutation();
CREATE TRIGGER jata_audit_no_truncate
BEFORE TRUNCATE ON public."AuditEvent"
FOR EACH STATEMENT EXECUTE FUNCTION public.jata_reject_audit_mutation();
COMMIT;
