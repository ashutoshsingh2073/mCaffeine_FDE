import { UUID_RE } from '../lib/httpError.js';

// All SQL for purchase orders. Passed into the app so tests can use a fake.
// Values come in already typed by poChecks.normalizePoInput (paise integers,
// 'YYYY-MM-DD' dates, quantity as a decimal string).

export class DuplicatePoNumberError extends Error {
  constructor() { super('This PO number already exists'); }
}

const isDuplicatePoNumber = (err) => err?.code === '23505' && err?.constraint === 'purchase_orders_po_number_key';

// '2.500' -> '2.5', '500.000' -> '500'
const cleanQuantity = (q) => (q === null ? null : q.includes('.') ? q.replace(/\.?0+$/, '') : q);

async function readLines(q, poId) {
  const { rows } = await q.query(
    `SELECT line_no, sku, description, quantity::text AS quantity, unit_price_paise, line_total_paise
       FROM po_line_items WHERE po_id = $1 ORDER BY line_no`,
    [poId],
  );
  return rows.map((l) => ({ ...l, quantity: cleanQuantity(l.quantity) }));
}

async function readHistory(q, poId) {
  const { rows } = await q.query(
    `SELECT h.id, h.action, h.from_status, h.to_status, h.remark, h.created_at,
            u.id AS actor_id, u.username AS actor_username, u.full_name AS actor_full_name
       FROM po_history h JOIN users u ON u.id = h.actor_id
      WHERE h.po_id = $1 ORDER BY h.id`,
    [poId],
  );
  return rows;
}

// INSERT only: there is no code anywhere that updates or deletes history,
// and the database refuses it too (migration 004).
async function insertHistory(q, { poId, action, from, to, actorId, remark }) {
  const { rows } = await q.query(
    `INSERT INTO po_history (po_id, action, from_status, to_status, actor_id, remark)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING id, action, from_status, to_status, remark, created_at`,
    [poId, action, from, to, actorId, remark ?? null],
  );
  return rows[0];
}

export function createPoRepo(getPool) {
  const db = () => {
    const pool = getPool();
    if (!pool) throw new Error('DATABASE_URL is not set');
    return pool;
  };

  async function transaction(fn) {
    const client = await db().connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  // One INSERT for all lines (one round trip, not one per line).
  async function insertLines(client, poId, lines) {
    if (lines.length === 0) return;
    await client.query(
      `INSERT INTO po_line_items (po_id, line_no, sku, description, quantity, unit_price_paise, line_total_paise)
       SELECT $1, * FROM unnest($2::int[], $3::text[], $4::text[], $5::numeric[], $6::bigint[], $7::bigint[])`,
      [
        poId,
        lines.map((_, i) => i + 1),
        lines.map((l) => l.sku),
        lines.map((l) => l.description),
        lines.map((l) => l.quantity),
        lines.map((l) => l.unit_price_paise),
        lines.map((l) => l.line_total_paise),
      ],
    );
  }

  return {
    // Creates a DRAFT. Throws DuplicatePoNumberError if the number is taken
    // (decided by the database's unique constraint, so it holds under races).
    // `extraction` = { method, extractedTotalPaise }, decided by the server
    // (verified reading receipt), never taken from the browser.
    async createDraft({ po, createdBy, pdf, extraction = { method: 'manual', extractedTotalPaise: null } }) {
      try {
        return await transaction(async (client) => {
          const { rows } = await client.query(
            `INSERT INTO purchase_orders
               (po_number, po_date, vendor_name, total_paise, extraction_method, extracted_total_paise,
                pdf_path, pdf_filename, pdf_size_bytes, created_by)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
             RETURNING id`,
            [po.po_number, po.po_date, po.vendor_name, po.total_paise, extraction.method, extraction.extractedTotalPaise,
              pdf.path, pdf.filename, pdf.size, createdBy],
          );
          await insertLines(client, rows[0].id, po.line_items);
          return rows[0].id;
        });
      } catch (err) {
        if (isDuplicatePoNumber(err)) throw new DuplicatePoNumberError();
        throw err;
      }
    },

    // Updates a PO's contents (and optionally its PDF). `guard(current)` runs
    // with the row locked (SELECT ... FOR UPDATE) and returns null to allow or
    // a denial { status, error } to refuse: so the permission/status check and
    // the write can't be split by a concurrent submit.
    // Returns { denial } or { oldPdfPath } (the replaced file, if any).
    // When a new PDF is given, `extraction` describes how it was read; without
    // a new PDF the stored method and extracted total are kept.
    async updateContents(id, { po, pdf, extraction }, guard) {
      if (!UUID_RE.test(id)) return { denial: guard(null) };
      try {
        return await transaction(async (client) => {
          const { rows } = await client.query(
            'SELECT id, created_by, status, pdf_path FROM purchase_orders WHERE id = $1 FOR UPDATE',
            [id],
          );
          const denial = guard(rows[0] ?? null);
          if (denial) return { denial };

          await client.query(
            `UPDATE purchase_orders
                SET po_number = $2, po_date = $3, vendor_name = $4, total_paise = $5,
                    pdf_path = COALESCE($6, pdf_path),
                    pdf_filename = COALESCE($7, pdf_filename),
                    pdf_size_bytes = COALESCE($8, pdf_size_bytes),
                    extraction_method = CASE WHEN $6::text IS NULL THEN extraction_method ELSE $9 END,
                    extracted_total_paise = CASE WHEN $6::text IS NULL THEN extracted_total_paise ELSE $10::bigint END,
                    updated_at = now()
              WHERE id = $1`,
            [id, po.po_number, po.po_date, po.vendor_name, po.total_paise, pdf?.path ?? null, pdf?.filename ?? null, pdf?.size ?? null,
              extraction?.method ?? 'manual', extraction?.extractedTotalPaise ?? null],
          );
          await client.query('DELETE FROM po_line_items WHERE po_id = $1', [id]);
          await insertLines(client, id, po.line_items);
          return { oldPdfPath: pdf ? rows[0].pdf_path : null };
        });
      } catch (err) {
        if (isDuplicatePoNumber(err)) throw new DuplicatePoNumberError();
        throw err;
      }
    },

    // Only says whether the number is taken (the same fact a 409 reveals).
    async poNumberExists(poNumber) {
      if (!poNumber) return false;
      const { rows } = await db().query('SELECT 1 FROM purchase_orders WHERE po_number = $1', [poNumber]);
      return rows.length > 0;
    },

    async findById(id) {
      if (!UUID_RE.test(id)) return null;
      const { rows } = await db().query(
        `SELECT p.*, u.username AS creator_username, u.full_name AS creator_full_name
           FROM purchase_orders p JOIN users u ON u.id = p.created_by
          WHERE p.id = $1`,
        [id],
      );
      if (!rows[0]) return null;
      const [lines, history] = await Promise.all([readLines(db(), id), readHistory(db(), id)]);
      return { ...rows[0], line_items: lines, history };
    },

    async listByCreator(userId) {
      const { rows } = await db().query(
        `SELECT p.id, p.po_number, p.po_date, p.vendor_name, p.total_paise, p.status,
                p.created_at, p.updated_at, p.submitted_at,
                (SELECT count(*) FROM po_line_items l WHERE l.po_id = p.id) AS line_count
           FROM purchase_orders p
          WHERE p.created_by = $1
          ORDER BY p.updated_at DESC`,
        [userId],
      );
      return rows;
    },

    // Approvers' queue: SUBMITTED POs from every creator except the approver
    // (they can't decide their own), oldest submission first.
    async listAwaitingDecision(approverId) {
      const { rows } = await db().query(
        `SELECT p.id, p.po_number, p.po_date, p.vendor_name, p.total_paise, p.status, p.submitted_at,
                u.username AS creator_username, u.full_name AS creator_full_name,
                (SELECT count(*) FROM po_line_items l WHERE l.po_id = p.id) AS line_count
           FROM purchase_orders p JOIN users u ON u.id = p.created_by
          WHERE p.status = 'SUBMITTED' AND p.created_by <> $1
          ORDER BY p.submitted_at ASC, p.id`,
        [approverId],
      );
      return rows;
    },

    // DRAFT/REJECTED -> SUBMITTED.
    // The row is locked (FOR UPDATE) so nothing can change between reading
    // the stored values, checking them and changing the status. `guard(po)`
    // gets the PO exactly as stored (never what the browser sent) and returns
    // null to allow, or a denial { status, error, issues? }.
    // The status change and the history entry commit together or not at all.
    async submit(id, { actorId, remark }, guard) {
      if (!UUID_RE.test(id)) return { denial: guard(null) };
      return transaction(async (client) => {
        const { rows } = await client.query('SELECT * FROM purchase_orders WHERE id = $1 FOR UPDATE', [id]);
        const current = rows[0] ? { ...rows[0], line_items: await readLines(client, id) } : null;
        const denial = guard(current);
        if (denial) return { denial };

        // Conditional update as well as the lock: belt and braces.
        const upd = await client.query(
          `UPDATE purchase_orders
              SET status = 'SUBMITTED', submitted_at = now(), updated_at = now()
            WHERE id = $1 AND created_by = $2 AND status IN ('DRAFT', 'REJECTED')
            RETURNING status`,
          [id, actorId],
        );
        if (upd.rowCount !== 1) return { conflict: true };
        const action = current.status === 'REJECTED' ? 'RESUBMIT' : 'SUBMIT';
        const entry = await insertHistory(client, { poId: id, action, from: current.status, to: 'SUBMITTED', actorId, remark });
        return { entry };
      });
    },

    // SUBMITTED -> APPROVED / REJECTED, as ONE conditional UPDATE:
    //   ... WHERE id = $1 AND status = 'SUBMITTED' AND created_by <> approver
    // If two approvers click at the same moment, Postgres lets exactly one
    // UPDATE match; the other sees status <> 'SUBMITTED', updates 0 rows and
    // gets { conflict: true } (-> 409). No history row is written for it.
    async decide(id, { actorId, decision, remark }) {
      if (!UUID_RE.test(id)) return { conflict: true };
      const to = decision === 'approve' ? 'APPROVED' : 'REJECTED';
      const action = decision === 'approve' ? 'APPROVE' : 'REJECT';
      return transaction(async (client) => {
        const upd = await client.query(
          `UPDATE purchase_orders SET status = $3, updated_at = now()
            WHERE id = $1 AND status = 'SUBMITTED' AND created_by <> $2
            RETURNING id`,
          [id, actorId, to],
        );
        if (upd.rowCount !== 1) return { conflict: true };
        const entry = await insertHistory(client, { poId: id, action, from: 'SUBMITTED', to, actorId, remark });
        return { entry };
      });
    },
  };
}
