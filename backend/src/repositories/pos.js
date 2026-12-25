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
    async createDraft({ po, createdBy, pdf }) {
      try {
        return await transaction(async (client) => {
          const { rows } = await client.query(
            `INSERT INTO purchase_orders
               (po_number, po_date, vendor_name, total_paise, extraction_method,
                pdf_path, pdf_filename, pdf_size_bytes, created_by)
             VALUES ($1, $2, $3, $4, 'manual', $5, $6, $7, $8)
             RETURNING id`,
            [po.po_number, po.po_date, po.vendor_name, po.total_paise, pdf.path, pdf.filename, pdf.size, createdBy],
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
    async updateContents(id, { po, pdf }, guard) {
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
                    updated_at = now()
              WHERE id = $1`,
            [id, po.po_number, po.po_date, po.vendor_name, po.total_paise, pdf?.path ?? null, pdf?.filename ?? null, pdf?.size ?? null],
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

    async findById(id) {
      if (!UUID_RE.test(id)) return null;
      const { rows } = await db().query(
        `SELECT p.*, u.username AS creator_username, u.full_name AS creator_full_name
           FROM purchase_orders p JOIN users u ON u.id = p.created_by
          WHERE p.id = $1`,
        [id],
      );
      if (!rows[0]) return null;
      const lines = await db().query(
        `SELECT line_no, sku, description, quantity::text AS quantity, unit_price_paise, line_total_paise
           FROM po_line_items WHERE po_id = $1 ORDER BY line_no`,
        [id],
      );
      return { ...rows[0], line_items: lines.rows.map((l) => ({ ...l, quantity: cleanQuantity(l.quantity) })) };
    },

    async listByCreator(userId) {
      const { rows } = await db().query(
        `SELECT p.id, p.po_number, p.po_date, p.vendor_name, p.total_paise, p.status,
                p.created_at, p.updated_at,
                (SELECT count(*) FROM po_line_items l WHERE l.po_id = p.id) AS line_count
           FROM purchase_orders p
          WHERE p.created_by = $1
          ORDER BY p.updated_at DESC`,
        [userId],
      );
      return rows;
    },
  };
}
