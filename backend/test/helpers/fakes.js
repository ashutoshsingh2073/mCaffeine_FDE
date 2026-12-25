// In-memory stand-ins for the users table, the PO tables and Supabase Storage,
// with the same behaviour the real ones have where it matters (unique PO
// numbers, guard-under-lock on update).
import { randomUUID } from 'node:crypto';
import { DuplicatePoNumberError } from '../../src/repositories/pos.js';

export const ID = {
  creator1: '11111111-1111-4111-8111-111111111111',
  creator2: '22222222-2222-4222-8222-222222222222',
  approver1: '33333333-3333-4333-8333-333333333333',
  lead1: '44444444-4444-4444-8444-444444444444',
};
const roles = { creator1: [true, false], creator2: [true, false], approver1: [false, true], lead1: [true, true] };

export function fakeUsers() {
  const rows = Object.entries(ID).map(([username, id]) => ({
    id, username, full_name: username, is_creator: roles[username][0], is_approver: roles[username][1], is_active: true,
  }));
  return {
    rows,
    async findByUsername(n) { return rows.find((u) => u.username === n) ?? null; },
    async findSessionUser(id) { const u = rows.find((x) => x.id === id); return u ? { ...u, revoked: false } : null; },
    async revokeSession() {},
  };
}

export function fakePos(users) {
  const rows = new Map();
  const history = []; // append-only in the fake too
  const historyOf = (id) => history.filter((h) => h.po_id === id).map((h) => {
    const u = users.rows.find((x) => x.id === h.actor_id);
    return { ...h, actor_username: u.username, actor_full_name: u.full_name };
  });
  const addHistory = (poId, action, from, to, actorId, remark) => {
    const entry = { id: history.length + 1, po_id: poId, action, from_status: from, to_status: to, actor_id: actorId, remark: remark ?? null, created_at: new Date().toISOString() };
    history.push(entry);
    return entry;
  };
  const taken = (num, exceptId) => [...rows.values()].some((r) => r.po_number === num && r.id !== exceptId);
  const api = {
    rows,
    history,
    failNextWrite: null, // set to an Error to simulate a database failure
    async createDraft({ po, createdBy, pdf }) {
      if (api.failNextWrite) { const e = api.failNextWrite; api.failNextWrite = null; throw e; }
      if (taken(po.po_number)) throw new DuplicatePoNumberError();
      const id = randomUUID();
      const now = new Date().toISOString();
      rows.set(id, {
        id, ...structuredClone(po), status: 'DRAFT', extraction_method: 'manual',
        pdf_path: pdf.path, pdf_filename: pdf.filename, pdf_size_bytes: pdf.size,
        created_by: createdBy, created_at: now, updated_at: now,
      });
      return id;
    },
    async updateContents(id, { po, pdf }, guard) {
      const cur = rows.get(id) ?? null;
      const denial = guard(cur);
      if (denial) return { denial };
      if (api.failNextWrite) { const e = api.failNextWrite; api.failNextWrite = null; throw e; }
      if (taken(po.po_number, id)) throw new DuplicatePoNumberError();
      const old = cur.pdf_path;
      Object.assign(cur, structuredClone(po), { updated_at: new Date().toISOString() });
      if (pdf) Object.assign(cur, { pdf_path: pdf.path, pdf_filename: pdf.filename, pdf_size_bytes: pdf.size });
      return { oldPdfPath: pdf ? old : null };
    },
    async findById(id) {
      const r = rows.get(id);
      if (!r) return null;
      const u = users.rows.find((x) => x.id === r.created_by);
      return { ...structuredClone(r), creator_username: u.username, creator_full_name: u.full_name, history: historyOf(id) };
    },
    async listAwaitingDecision(approverId) {
      return [...rows.values()].filter((r) => r.status === 'SUBMITTED' && r.created_by !== approverId)
        .sort((a, b) => a.submitted_at.localeCompare(b.submitted_at))
        .map((r) => ({ id: r.id, po_number: r.po_number, submitted_at: r.submitted_at }));
    },
    async submit(id, { actorId, remark }, guard) {
      const cur = rows.get(id) ?? null;
      const denial = guard(cur && structuredClone(cur));
      if (denial) return { denial };
      if (!['DRAFT', 'REJECTED'].includes(cur.status) || cur.created_by !== actorId) return { conflict: true };
      const from = cur.status;
      cur.status = 'SUBMITTED';
      cur.submitted_at = new Date(Date.now() + rows.size).toISOString();
      return { entry: addHistory(id, from === 'REJECTED' ? 'RESUBMIT' : 'SUBMIT', from, 'SUBMITTED', actorId, remark) };
    },
    // Same semantics as the conditional UPDATE: only matches SUBMITTED and not own.
    async decide(id, { actorId, decision, remark }) {
      const cur = rows.get(id);
      if (!cur || cur.status !== 'SUBMITTED' || cur.created_by === actorId) return { conflict: true };
      const to = decision === 'approve' ? 'APPROVED' : 'REJECTED';
      cur.status = to;
      return { entry: addHistory(id, decision === 'approve' ? 'APPROVE' : 'REJECT', 'SUBMITTED', to, actorId, remark) };
    },
    async listByCreator(userId) {
      return [...rows.values()].filter((r) => r.created_by === userId)
        .map((r) => ({ id: r.id, po_number: r.po_number, status: r.status, line_count: r.line_items.length }));
    },
  };
  return api;
}

export function fakeStorage() {
  const files = new Map();
  return {
    files,
    failUpload: false,
    async upload(buffer) {
      if (this.failUpload) throw new Error('storage down');
      const path = `pos/${randomUUID()}.pdf`;
      files.set(path, buffer);
      return path;
    },
    async remove(path) { files.delete(path); },
    async signedUrl(path, seconds) { return `https://storage.example/sign/${path}?expires=${seconds}`; },
  };
}

// A small but real PDF.
export const PDF = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [] /Count 0 >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n');
// A PNG renamed to .pdf
export const FAKE_PDF = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(200)]);
