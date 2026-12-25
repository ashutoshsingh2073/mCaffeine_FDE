-- The PO total as it was read from the PDF (before the creator changed
-- anything). NULL when the details were typed by hand or no total was read.
-- Lets the approver see when the entered total differs from the document.
ALTER TABLE purchase_orders ADD COLUMN extracted_total_paise bigint;

-- Same workflow rules as 004, with the new column locked together with the
-- rest of the contents once a PO is submitted.
CREATE OR REPLACE FUNCTION purchase_orders_enforce_workflow() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'A PO''s creator cannot change' USING ERRCODE = 'check_violation';
  END IF;

  IF OLD.status = 'APPROVED' THEN
    RAISE EXCEPTION 'PO % is approved and final', OLD.po_number USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status AND NOT (
       (OLD.status = 'DRAFT'     AND NEW.status = 'SUBMITTED')
    OR (OLD.status = 'SUBMITTED' AND NEW.status IN ('APPROVED', 'REJECTED'))
    OR (OLD.status = 'REJECTED'  AND NEW.status = 'SUBMITTED')
  ) THEN
    RAISE EXCEPTION 'Status change % -> % is not allowed', OLD.status, NEW.status USING ERRCODE = 'check_violation';
  END IF;

  IF OLD.status NOT IN ('DRAFT', 'REJECTED') AND
     (NEW.po_number, NEW.po_date, NEW.vendor_name, NEW.total_paise, NEW.extraction_method,
      NEW.extracted_total_paise, NEW.pdf_path, NEW.pdf_filename, NEW.pdf_size_bytes)
     IS DISTINCT FROM
     (OLD.po_number, OLD.po_date, OLD.vendor_name, OLD.total_paise, OLD.extraction_method,
      OLD.extracted_total_paise, OLD.pdf_path, OLD.pdf_filename, OLD.pdf_size_bytes)
  THEN
    RAISE EXCEPTION 'PO % is % and locked', OLD.po_number, OLD.status USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END $$;
