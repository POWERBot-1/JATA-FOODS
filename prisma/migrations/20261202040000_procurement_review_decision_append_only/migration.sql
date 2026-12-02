-- Phase 27C: database-level append-only guard for procurement review decisions.
-- CI applies this migration source only to its exact disposable PostgreSQL database.
CREATE OR REPLACE FUNCTION public.reject_procurement_review_decision_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  RAISE EXCEPTION 'Procurement review decisions are append-only'
    USING ERRCODE = '55000';
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS procurement_review_decision_no_update_delete
  ON public."ProcurementReviewDecision";
CREATE TRIGGER procurement_review_decision_no_update_delete
  BEFORE UPDATE OR DELETE ON public."ProcurementReviewDecision"
  FOR EACH ROW
  EXECUTE FUNCTION public.reject_procurement_review_decision_mutation();

DROP TRIGGER IF EXISTS procurement_review_decision_no_truncate
  ON public."ProcurementReviewDecision";
CREATE TRIGGER procurement_review_decision_no_truncate
  BEFORE TRUNCATE ON public."ProcurementReviewDecision"
  FOR EACH STATEMENT
  EXECUTE FUNCTION public.reject_procurement_review_decision_mutation();
