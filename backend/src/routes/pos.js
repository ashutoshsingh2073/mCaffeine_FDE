import { Router } from 'express';
import { requireAuth, requireCreator, requireApprover } from '../middleware/auth.js';
import { uploadPdf } from '../middleware/upload.js';
import { canView, canEdit, canSubmit, canDecide } from '../policies/poPolicy.js';
import { normalizePoInput, runChecks } from '../validation/poChecks.js';
import { rateLimit } from 'express-rate-limit';
import { looksLikePdf } from '../lib/pdf.js';
import { needsPassword } from '../extraction/textLayer.js';
import { extractPo, resultFromScan } from '../extraction/extractPo.js';
import { ExtractionError } from '../extraction/errors.js';
import { signReceipt, verifyReceipt, sha256 } from '../extraction/receipt.js';
import { createJob, getJob, cancelJob, jobView } from '../extraction/ocr/jobs.js';
import { HttpError } from '../lib/httpError.js';
import { removeQuietly, SIGNED_URL_SECONDS } from '../lib/storage.js';
import { DuplicatePoNumberError } from '../repositories/pos.js';
import { logger } from '../lib/logger.js';

const DUPLICATE_MESSAGE = 'This PO number already exists';
const MAX_REMARK = 1000;

// Remarks/reasons arrive as JSON: { "remark": "..." } (or "reason" for reject).
function readRemark(req, { key = 'remark', required = false, label = 'Remark' } = {}) {
  const raw = req.body?.[key];
  if (raw !== undefined && raw !== null && typeof raw !== 'string') throw new HttpError(400, `${label} must be text.`, { field: key });
  const text = typeof raw === 'string' ? raw.trim().replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '') : '';
  if (required && !text) throw new HttpError(400, `${label} is required.`, { field: key });
  if (text.length > MAX_REMARK) throw new HttpError(400, `${label} must be at most ${MAX_REMARK} characters.`, { field: key });
  return text || null;
}

// The PO exactly as stored, in the shape poChecks understands.
function typedFromRow(row) {
  return {
    po_number: row.po_number,
    po_date: row.po_date,
    vendor_name: row.vendor_name,
    total_paise: row.total_paise,
    line_items: row.line_items.map((l) => ({
      sku: l.sku,
      description: l.description,
      quantity: l.quantity,
      unit_price_paise: l.unit_price_paise,
      line_total_paise: l.line_total_paise,
    })),
  };
}

// The PO fields arrive as JSON in the multipart text field "data".
function readPoInput(req) {
  const raw = req.body?.data;
  if (typeof raw !== 'string') throw new HttpError(400, 'The PO details are missing.');
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HttpError(400, 'The PO details are not valid JSON.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new HttpError(400, 'The PO details are not valid.');
  if (Array.isArray(parsed.line_items) && parsed.line_items.length > 500) throw new HttpError(400, 'Too many line items.');

  const { po, problems } = normalizePoInput(parsed);
  // The only hard requirements for saving a draft. Everything else is
  // reported by runChecks and must be fixed before submitting.
  if (!po.po_number) throw new HttpError(400, 'Enter the PO number to save a draft.', { field: 'po_number' });
  if (po.po_number.length > 50) throw new HttpError(400, 'The PO number must be at most 50 characters.', { field: 'po_number' });
  return { po, problems };
}

const PASSWORD_MESSAGE = 'This PDF is password-protected. Remove the password and upload it again, or enter the details by hand.';

async function readPdf(req, { required, missingMessage = 'Attach the PO PDF to save a draft.' }) {
  if (!req.file) {
    if (required) throw new HttpError(400, missingMessage, { field: 'pdf' });
    return null;
  }
  if (!looksLikePdf(req.file.buffer)) {
    throw new HttpError(400, 'This file is not a valid PDF. Please upload the PO as a PDF.', { field: 'pdf' });
  }
  // A PDF that needs a password can't be read by us or opened by the approver.
  let locked;
  try {
    locked = await needsPassword(req.file.buffer);
  } catch (err) {
    if (err instanceof ExtractionError) throw new HttpError(503, err.userMessage, { field: 'pdf' });
    throw err;
  }
  if (locked) throw new HttpError(400, PASSWORD_MESSAGE, { field: 'pdf' });
  // Display name only. Strip path parts and control characters.
  const filename = (req.file.originalname || 'po.pdf').split(/[\\/]/).pop().replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 200) || 'po.pdf';
  return { buffer: req.file.buffer, filename, size: req.file.size };
}

async function uploadToStorage(storage, buffer) {
  try {
    return await storage.upload(buffer);
  } catch (err) {
    logger.error('PDF upload to storage failed', { error: err.message });
    throw new HttpError(502, 'Could not store the PDF right now. Please try again in a minute.');
  }
}

// What the API returns for one PO. Never exposes pdf_path (internal).
function present(row, user) {
  const po = typedFromRow(row);
  const history = (row.history ?? []).map((h) => ({
    id: h.id,
    action: h.action,
    from_status: h.from_status,
    to_status: h.to_status,
    remark: h.remark,
    at: h.created_at,
    by: { id: h.actor_id, username: h.actor_username, full_name: h.actor_full_name },
  }));
  const lastReject = row.status === 'REJECTED' ? [...history].reverse().find((h) => h.action === 'REJECT') : null;
  return {
    id: row.id,
    ...po,
    status: row.status,
    extraction_method: row.extraction_method,
    // The total as read from the PDF (null if typed by hand / not found), so
    // the approver can see when the creator changed it.
    extracted_total_paise: row.extracted_total_paise ?? null,
    total_changed_from_pdf: row.extracted_total_paise !== null && row.extracted_total_paise !== undefined
      && row.extracted_total_paise !== row.total_paise,
    created_by: { id: row.created_by, username: row.creator_username, full_name: row.creator_full_name },
    created_at: row.created_at,
    updated_at: row.updated_at,
    submitted_at: row.submitted_at,
    pdf: { filename: row.pdf_filename, size_bytes: row.pdf_size_bytes },
    checks: runChecks(po),
    rejection: lastReject ? { reason: lastReject.remark, by: lastReject.by, at: lastReject.at } : null,
    history,
    // For the UI only (which buttons to show). The server re-checks on every action.
    permissions: {
      can_edit: canEdit(user, row).ok,
      can_submit: canSubmit(user, row).ok,
      can_decide: canDecide(user, row).ok,
    },
  };
}

const RECEIPT_MESSAGES = {
  expired: 'The details read from this PDF are more than 8 hours old. Please read the PDF again before saving.',
  invalid: 'The details read from this PDF could not be verified. Please read the PDF again before saving.',
};

// How a saved PDF was read. No receipt: typed by hand ("manual"). A receipt
// that is expired or doesn't verify for this exact file and user is refused,
// so the creator reads the PDF again (nothing is uploaded or saved first).
function extractionFor(req, pdf) {
  const receipt = req.body?.extraction_receipt;
  if (receipt === undefined || receipt === '') return { method: 'manual', extractedTotalPaise: null };
  const verified = verifyReceipt(receipt, { userId: req.user.id, buffer: pdf.buffer });
  if (!verified.ok) {
    logger.warn('Reading receipt refused', { userId: req.user.id, reason: verified.reason });
    throw new HttpError(400, RECEIPT_MESSAGES[verified.reason], { field: 'extraction_receipt' });
  }
  return { method: verified.method, extractedTotalPaise: verified.extractedTotalPaise };
}

export const SCAN_MESSAGE = 'Reading the scanned PDF, this can take a minute';

export function poRouter({ users, pos, storage, extractLimit = { windowMs: 10 * 60 * 1000, limit: 30 } }) {
  const router = Router();
  router.use(requireAuth(users)); // 401 for every PO route without a valid login

  const extractLimiter = rateLimit({
    ...extractLimit,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    keyGenerator: (req) => `extract:${req.user.id}`,
    handler: (req, res, next) => next(new HttpError(429, 'Too many PDFs read in a short time. Please wait a few minutes, or enter the details by hand.')),
  });

  // Read a PO PDF to pre-fill the form. Saves nothing and submits nothing:
  // the creator reviews the details and saves/submits as usual.
  // What the browser gets for a read PDF (text layer or OCR): the values as
  // read, the checks, a duplicate warning and the signed reading receipt.
  const responseBody = async (result, { userId, sha }) => {
    const duplicate = result.status === 'read' && await pos.poNumberExists(result.normalized_po_number);
    return {
      status: result.status,                 // 'read' | 'unreadable' | 'failed'
      method: result.method,                 // decided here: 'text_layer', 'ocr' or 'manual'
      message: result.message,
      fields: result.fields,
      missing: result.missing,
      checks: result.checks,
      review: result.review,                 // OCR only: values to check closely, and why
      review_count: result.review_count,     // OCR only: how many values are highlighted
      ocr_confidence: result.ocr_confidence, // OCR only: Tesseract's mean confidence, 0-100
      reason: result.reason,                 // why it couldn't be read (for logs and support)
      duplicate_po_number: duplicate ? DUPLICATE_MESSAGE : null,
      receipt: result.status === 'read'
        ? signReceipt({ userId, sha, method: result.method, extractedTotalPaise: result.extracted_total_paise })
        : null,
    };
  };

  router.post('/extract', requireCreator, extractLimiter, uploadPdf, async (req, res) => {
    const pdf = await readPdf(req, { required: true, missingMessage: 'Choose a PDF to read.' });
    const started = Date.now();
    const result = await extractPo(pdf.buffer);
    logger.info('PDF read for pre-fill', {
      userId: req.user.id, status: result.status, reason: result.reason, ms: Date.now() - started,
      lines: result.fields.line_items.length, missing: result.missing.length, ocr: result.needs_ocr,
    });
    const userId = req.user.id;
    const sha = sha256(pdf.buffer);

    // No usable text: read the scan with OCR in the background. The answer
    // comes back at once; the page asks GET /extract/:jobId for the result.
    if (result.needs_ocr) {
      let job;
      try {
        job = createJob({
          userId,
          buffer: pdf.buffer,
          finish: async (output) => responseBody(resultFromScan(output.words), { userId, sha }),
        });
      } catch (err) {
        if (err instanceof ExtractionError) return res.status(503).json({ error: err.userMessage, status: 'failed', message: err.userMessage });
        throw err;
      }
      return res.status(202).json({ ...jobView(job), message: SCAN_MESSAGE });
    }

    const body = await responseBody(result, { userId, sha });
    // Busy is the one temporary failure: a 503 the browser shows as an error.
    if (result.reason === 'busy') return res.status(503).json({ ...body, error: result.message });
    res.json(body);
  });

  // The state of a background OCR read: queued, running (page x of y), or the
  // finished result. Only the creator who started it can see it.
  router.get('/extract/:jobId', requireCreator, (req, res) => {
    const job = getJob(req.params.jobId, req.user.id);
    if (!job) throw new HttpError(404, 'This reading is no longer available. Please choose the PDF again.');
    const view = jobView(job);
    res.json(view.status === 'ocr_queued' || view.status === 'ocr_running' ? { ...view, message: SCAN_MESSAGE } : view);
  });

  // The creator chose another file or left the page: stop reading.
  router.delete('/extract/:jobId', requireCreator, (req, res) => {
    cancelJob(req.params.jobId, req.user.id);
    res.status(204).end();
  });

  // My POs (newest first). Approvers' queue of submitted POs comes later.
  router.get('/', async (req, res) => {
    const rows = await pos.listByCreator(req.user.id);
    res.json({ pos: rows });
  });

  // Create a DRAFT: PDF + PO number required; other problems are allowed.
  // Order matters: auth and role first (so strangers can't make us buffer
  // files), then validate, then upload, then the database. If the database
  // refuses, the uploaded file is deleted again.
  router.post('/', requireCreator, uploadPdf, async (req, res) => {
    const { po, problems } = readPoInput(req);
    const pdf = await readPdf(req, { required: true });
    const extraction = extractionFor(req, pdf);

    const path = await uploadToStorage(storage, pdf.buffer);
    let id;
    try {
      id = await pos.createDraft({ po, createdBy: req.user.id, pdf: { path, filename: pdf.filename, size: pdf.size }, extraction });
    } catch (err) {
      await removeQuietly(storage, path, 'PO draft was not saved');
      if (err instanceof DuplicatePoNumberError) {
        // Deliberately says nothing about who owns the existing PO.
        logger.warn('Duplicate PO number refused', { userId: req.user.id, poNumber: po.po_number });
        throw new HttpError(409, DUPLICATE_MESSAGE, { field: 'po_number' });
      }
      throw err;
    }

    logger.info('PO draft created', { poId: id, poNumber: po.po_number, userId: req.user.id });
    const saved = await pos.findById(id);
    res.status(201).json({ po: present(saved, req.user), input_problems: problems });
  });

  router.get('/:id', async (req, res) => {
    const row = await pos.findById(req.params.id);
    const decision = canView(req.user, row);
    if (!decision.ok) throw new HttpError(decision.status, decision.error);
    res.json({ po: present(row, req.user) });
  });

  // Edit a DRAFT/REJECTED PO, optionally replacing its PDF.
  router.put('/:id', requireCreator, uploadPdf, async (req, res) => {
    // Cheap check first, so nobody can push files into storage for a PO they
    // can't edit. It is repeated under a row lock inside updateContents.
    const before = await pos.findById(req.params.id);
    const first = canEdit(req.user, before);
    if (!first.ok) throw new HttpError(first.status, first.error);

    const { po, problems } = readPoInput(req);
    const pdf = await readPdf(req, { required: false });
    const extraction = pdf ? extractionFor(req, pdf) : undefined;
    const newPath = pdf ? await uploadToStorage(storage, pdf.buffer) : null;

    let result;
    try {
      result = await pos.updateContents(
        req.params.id,
        { po, pdf: pdf && { path: newPath, filename: pdf.filename, size: pdf.size }, extraction },
        (current) => {
          const d = canEdit(req.user, current);
          return d.ok ? null : d;
        },
      );
    } catch (err) {
      if (newPath) await removeQuietly(storage, newPath, 'PO edit was not saved');
      if (err instanceof DuplicatePoNumberError) throw new HttpError(409, DUPLICATE_MESSAGE, { field: 'po_number' });
      throw err;
    }
    if (result.denial) {
      if (newPath) await removeQuietly(storage, newPath, 'PO edit was refused');
      throw new HttpError(result.denial.status, result.denial.error);
    }
    // The old PDF is only deleted after the database points at the new one.
    if (result.oldPdfPath) await removeQuietly(storage, result.oldPdfPath, 'PDF replaced');

    logger.info('PO updated', { poId: req.params.id, userId: req.user.id, pdfReplaced: !!pdf });
    const saved = await pos.findById(req.params.id);
    res.json({ po: present(saved, req.user), input_problems: problems });
  });

  // Submit (DRAFT -> SUBMITTED) or resubmit (REJECTED -> SUBMITTED).
  // Takes no PO values from the browser: it submits what is stored, after
  // running every check again on those stored values. Body: { remark? }.
  router.post('/:id/submit', requireCreator, async (req, res) => {
    const remark = readRemark(req);
    const result = await pos.submit(req.params.id, { actorId: req.user.id, remark }, (current) => {
      const d = canSubmit(req.user, current);
      if (!d.ok) return d;
      const checks = runChecks(typedFromRow(current));
      if (!checks.ready_to_submit) {
        return {
          status: 422,
          error: 'This PO has problems that must be fixed before it can be submitted.',
          issues: checks.issues,
        };
      }
      return null;
    });
    if (result.denial) {
      const err = new HttpError(result.denial.status, result.denial.error);
      if (result.denial.issues) err.issues = result.denial.issues;
      throw err;
    }
    if (result.conflict) throw new HttpError(409, 'This PO was changed by someone else. Reload the page and try again.');

    logger.info('PO submitted', { poId: req.params.id, userId: req.user.id, action: result.entry.action });
    res.json({ po: present(await pos.findById(req.params.id), req.user) });
  });

  // Approve / reject. Only Approvers (403 for anyone else, before anything is
  // looked up), never on their own PO (403), only while SUBMITTED (409).
  // The final word is the conditional UPDATE in pos.decide(), which makes two
  // simultaneous decisions impossible: one wins, the other gets 409.
  const decide = (decision) => async (req, res) => {
    const remark = decision === 'reject'
      ? readRemark(req, { key: 'reason', required: true, label: 'A reason for the rejection' })
      : readRemark(req);

    const row = await pos.findById(req.params.id);
    const d = canDecide(req.user, row);
    if (!d.ok) throw new HttpError(d.status, d.error);

    const result = await pos.decide(req.params.id, { actorId: req.user.id, decision, remark });
    if (result.conflict) {
      logger.warn('Decision lost a race or PO changed', { poId: req.params.id, userId: req.user.id, decision });
      throw new HttpError(409, 'This PO is no longer waiting for a decision. Someone may have just decided it. Reload to see its status.');
    }
    logger.info(`PO ${decision === 'approve' ? 'approved' : 'rejected'}`, { poId: req.params.id, userId: req.user.id });
    res.json({ po: present(await pos.findById(req.params.id), req.user) });
  };
  router.post('/:id/approve', requireApprover, decide('approve'));
  router.post('/:id/reject', requireApprover, decide('reject'));

  // Open the original PDF: permission check first, then a short-lived signed
  // URL from the private bucket, as a redirect (works as a plain link).
  router.get('/:id/pdf', async (req, res) => {
    const row = await pos.findById(req.params.id);
    const decision = canView(req.user, row);
    if (!decision.ok) throw new HttpError(decision.status, decision.error);

    let url;
    try {
      url = await storage.signedUrl(row.pdf_path, SIGNED_URL_SECONDS);
    } catch (err) {
      logger.error('Could not create signed PDF URL', { poId: row.id, error: err.message });
      throw new HttpError(502, 'Could not open the PDF right now. Please try again in a minute.');
    }
    res.redirect(302, url);
  });

  return router;
}

// GET /api/approvals: POs waiting for a decision, oldest submission first.
export function approvalsRouter({ users, pos }) {
  const router = Router();
  router.use(requireAuth(users), requireApprover);
  router.get('/', async (req, res) => {
    res.json({ pos: await pos.listAwaitingDecision(req.user.id) });
  });
  return router;
}
