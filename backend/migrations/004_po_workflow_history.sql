-- 004: the approval workflow and its audit trail.
--
-- The app (src/policies/poPolicy.js + src/routes/pos.js) decides who may do
-- what. The rules below are a second line of defence in the database itself,
-- so a bug in the app (or a manual SQL session) can't break the workflow or
-- rewrite history.

-- When the PO entered SUBMITTED most recently (approvers' queue: oldest first).
ALTER TABLE purchase_orders ADD COLUMN submitted_at timestamptz;

-- ---------------------------------------------------------------------------
-- Action history: one row per submit, resubmit, approve and reject.
-- ---------------------------------------------------------------------------
CREATE TABLE po_history (
  id           bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  po_id        uuid        NOT NULL REFERENCES purchase_orders(id),   -- no cascade: a PO with history can't be deleted
  action       text        NOT NULL CHECK (action IN ('SUBMIT', 'RESUBMIT', 'APPROVE', 'REJECT')),
  from_status  text        NOT NULL,
  to_status    text        NOT NULL,
  actor_id     uuid        NOT NULL REFERENCES users(id),
  remark       text        CHECK (remark IS NULL OR length(remark) <= 1000),
  created_at   timestamptz NOT NULL DEFAULT now(),                     -- server (database) time, never the browser's

  -- A rejection must say why.
  CONSTRAINT po_history_reject_needs_reason CHECK (action <> 'REJECT' OR length(btrim(coalesce(remark, ''))) > 0),
  -- The action must match the status change it records.
  CONSTRAINT po_history_action_matches CHECK (
       (action = 'SUBMIT'   AND from_status = 'DRAFT'     AND to_status = 'SUBMITTED')
    OR (action = 'RESUBMIT' AND from_status = 'REJECTED'  AND to_status = 'SUBMITTED')
    OR (action = 'APPROVE'  AND from_status = 'SUBMITTED' AND to_status = 'APPROVED')
    OR (action = 'REJECT'   AND from_status = 'SUBMITTED' AND to_status = 'REJECTED')
  )
);
CREATE INDEX po_history_po_idx ON po_history (po_id, id);

-- Append-only: UPDATE, DELETE and TRUNCATE are refused for everyone, including
-- the app's own database user. (Only the table owner could deliberately switch
-- the trigger off with ALTER TABLE, which itself is a visible schema change.)
CREATE FUNCTION po_history_is_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'po_history is append-only: % is not allowed', TG_OP
    USING ERRCODE = 'insufficient_privilege';
END $$;

CREATE TRIGGER po_history_no_update_delete
  BEFORE UPDATE OR DELETE ON po_history
  FOR EACH ROW EXECUTE FUNCTION po_history_is_append_only();
CREATE TRIGGER po_history_no_truncate
  BEFORE TRUNCATE ON po_history
  FOR EACH STATEMENT EXECUTE FUNCTION po_history_is_append_only();

ALTER TABLE po_history ENABLE ROW LEVEL SECURITY;   -- not reachable through Supabase's public API

-- ---------------------------------------------------------------------------
-- Status flow and locking, enforced on purchase_orders.
-- ---------------------------------------------------------------------------
CREATE FUNCTION purchase_orders_enforce_workflow() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'A PO''s creator cannot change' USING ERRCODE = 'check_violation';
  END IF;

  -- APPROVED is final: nothing about it can change.
  IF OLD.status = 'APPROVED' THEN
    RAISE EXCEPTION 'PO % is approved and final', OLD.po_number USING ERRCODE = 'check_violation';
  END IF;

  -- Only the allowed status changes.
  IF NEW.status IS DISTINCT FROM OLD.status AND NOT (
       (OLD.status = 'DRAFT'     AND NEW.status = 'SUBMITTED')
    OR (OLD.status = 'SUBMITTED' AND NEW.status IN ('APPROVED', 'REJECTED'))
    OR (OLD.status = 'REJECTED'  AND NEW.status = 'SUBMITTED')
  ) THEN
    RAISE EXCEPTION 'Status change % -> % is not allowed', OLD.status, NEW.status USING ERRCODE = 'check_violation';
  END IF;

  -- Contents (including the PDF) are locked unless the PO is DRAFT or REJECTED.
  IF OLD.status NOT IN ('DRAFT', 'REJECTED') AND
     (NEW.po_number, NEW.po_date, NEW.vendor_name, NEW.total_paise, NEW.extraction_method,
      NEW.pdf_path, NEW.pdf_filename, NEW.pdf_size_bytes)
     IS DISTINCT FROM
     (OLD.po_number, OLD.po_date, OLD.vendor_name, OLD.total_paise, OLD.extraction_method,
      OLD.pdf_path, OLD.pdf_filename, OLD.pdf_size_bytes)
  THEN
    RAISE EXCEPTION 'PO % is % and locked', OLD.po_number, OLD.status USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END $$;

CREATE TRIGGER purchase_orders_workflow
  BEFORE UPDATE ON purchase_orders
  FOR EACH ROW EXECUTE FUNCTION purchase_orders_enforce_workflow();

-- Line items can only change while their PO is DRAFT or REJECTED.
CREATE FUNCTION po_line_items_locked_with_po() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  parent_status text;
BEGIN
  SELECT status INTO parent_status FROM purchase_orders
   WHERE id = CASE WHEN TG_OP = 'DELETE' THEN OLD.po_id ELSE NEW.po_id END;
  -- parent_status is NULL when the PO itself is being deleted (cascade).
  IF parent_status IS NOT NULL AND parent_status NOT IN ('DRAFT', 'REJECTED') THEN
    RAISE EXCEPTION 'Line items of a % PO are locked', parent_status USING ERRCODE = 'check_violation';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $$;

CREATE TRIGGER po_line_items_lock
  BEFORE INSERT OR UPDATE OR DELETE ON po_line_items
  FOR EACH ROW EXECUTE FUNCTION po_line_items_locked_with_po();
