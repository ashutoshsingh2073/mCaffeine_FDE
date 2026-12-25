-- 003: purchase orders and their line items.
--
-- Money: BIGINT paise (₹1 = 100 paise), never floating point.
-- Dates: DATE ('YYYY-MM-DD'), returned to the app as a plain string, so no
--        timezone conversion can shift the day.
-- Drafts may be incomplete: only po_number and the PDF are required here.
-- Everything else is checked by src/validation/poChecks.js before submit.

CREATE TABLE purchase_orders (
  id                uuid        PRIMARY KEY DEFAULT gen_random_uuid(),

  -- Unique in the database itself (any status, any creator). The app stores it
  -- normalised (trimmed, single spaces, uppercase) and the CHECK guarantees
  -- that, so "po-2026-001 " can't sneak in as a different PO.
  po_number         text        NOT NULL
                                CONSTRAINT purchase_orders_po_number_key UNIQUE
                                CONSTRAINT purchase_orders_po_number_normalised CHECK (
                                  po_number = upper(btrim(regexp_replace(po_number, '\s+', ' ', 'g')))
                                  AND length(po_number) BETWEEN 1 AND 50
                                ),
  po_date           date,
  vendor_name       text,
  total_paise       bigint,

  status            text        NOT NULL DEFAULT 'DRAFT'
                                CHECK (status IN ('DRAFT', 'SUBMITTED', 'APPROVED', 'REJECTED')),
  extraction_method text        NOT NULL DEFAULT 'manual'
                                CHECK (extraction_method IN ('manual', 'text_layer', 'ocr')),

  -- The original PDF, in the private Supabase Storage bucket. pdf_path is a
  -- random object name (never shown to users); pdf_filename is what the user
  -- uploaded, for display only.
  pdf_path          text        NOT NULL UNIQUE,
  pdf_filename      text        NOT NULL,
  pdf_size_bytes    integer     NOT NULL CHECK (pdf_size_bytes BETWEEN 1 AND 5242880),

  created_by        uuid        NOT NULL REFERENCES users(id),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX purchase_orders_created_by_idx ON purchase_orders (created_by, updated_at DESC);
CREATE INDEX purchase_orders_status_idx ON purchase_orders (status, updated_at DESC);

CREATE TABLE po_line_items (
  po_id             uuid        NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
  line_no           integer     NOT NULL CHECK (line_no >= 1),
  sku               text,
  description       text,
  quantity          numeric(15, 3),     -- exact decimal, e.g. 500 or 2.5
  unit_price_paise  bigint,
  line_total_paise  bigint,             -- as printed on the PO (checked, not computed)
  PRIMARY KEY (po_id, line_no)
);

-- Not reachable through Supabase's public REST API (same as users).
ALTER TABLE purchase_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE po_line_items ENABLE ROW LEVEL SECURITY;
