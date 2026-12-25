import { Router } from 'express';
import { requireAuth, requireCreator } from '../middleware/auth.js';
import { uploadPdf } from '../middleware/upload.js';
import { canView, canEdit } from '../policies/poPolicy.js';
import { normalizePoInput, runChecks } from '../validation/poChecks.js';
import { looksLikePdf } from '../lib/pdf.js';
import { HttpError } from '../lib/httpError.js';
import { removeQuietly, SIGNED_URL_SECONDS } from '../lib/storage.js';
import { DuplicatePoNumberError } from '../repositories/pos.js';
import { logger } from '../lib/logger.js';

const DUPLICATE_MESSAGE = 'This PO number already exists';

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

function readPdf(req, { required }) {
  if (!req.file) {
    if (required) throw new HttpError(400, 'Attach the PO PDF to save a draft.', { field: 'pdf' });
    return null;
  }
  if (!looksLikePdf(req.file.buffer)) {
    throw new HttpError(400, 'This file is not a valid PDF. Please upload the PO as a PDF.', { field: 'pdf' });
  }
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
  const po = {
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
  return {
    id: row.id,
    ...po,
    status: row.status,
    extraction_method: row.extraction_method,
    created_by: { id: row.created_by, username: row.creator_username, full_name: row.creator_full_name },
    created_at: row.created_at,
    updated_at: row.updated_at,
    pdf: { filename: row.pdf_filename, size_bytes: row.pdf_size_bytes },
    checks: runChecks(po),
    permissions: { can_edit: canEdit(user, row).ok },
  };
}

export function poRouter({ users, pos, storage }) {
  const router = Router();
  router.use(requireAuth(users)); // 401 for every PO route without a valid login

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
    const pdf = readPdf(req, { required: true });

    const path = await uploadToStorage(storage, pdf.buffer);
    let id;
    try {
      id = await pos.createDraft({ po, createdBy: req.user.id, pdf: { path, filename: pdf.filename, size: pdf.size } });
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
    const pdf = readPdf(req, { required: false });
    const newPath = pdf ? await uploadToStorage(storage, pdf.buffer) : null;

    let result;
    try {
      result = await pos.updateContents(
        req.params.id,
        { po, pdf: pdf && { path: newPath, filename: pdf.filename, size: pdf.size } },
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
