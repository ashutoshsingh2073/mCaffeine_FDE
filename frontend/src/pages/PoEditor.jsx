import { useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import {
  normalizePoInput, runChecks, parseFlexibleDate, parseMoney, formatDate, formatINR, paiseToRupeeString,
} from '@po-checks'
import { api } from '../api.js'
import { StatusBadge } from '../components/Layout.jsx'
import { History, RejectionNotice, OpenPdfButton } from '../components/PoParts.jsx'

const MAX_PDF_BYTES = 5 * 1024 * 1024
let rowKey = 0
const emptyLine = () => ({ key: ++rowKey, sku: '', description: '', quantity: '', unit_price: '', line_total: '' })
const emptyForm = () => ({ po_number: '', po_date: '', vendor_name: '', total: '', line_items: [emptyLine()] })

const LINE_FIELDS = ['sku', 'description', 'quantity', 'unit_price', 'line_total']
const HEADER_FIELDS = ['po_number', 'po_date', 'vendor_name', 'total']
const POLL_MS = 2000
export const SCAN_MESSAGE = 'Reading the scanned PDF, this can take a minute'
export const SCAN_READ_MESSAGE = 'This was read from a scan. Please check every value.'

// Why a value read by OCR is highlighted (reasons come from the server).
const REVIEW_TEXT = {
  low_confidence: 'The scan is unclear here. Check it against the PDF.',
  confusable_characters: 'May contain look-alike characters (0/O, 1/l, 5/S, 8/B). Check it against the PDF.',
  unexpected_characters: 'Has characters a number can’t have (often a ₹ sign read wrongly). Check it against the PDF.',
}
const reviewText = (reasons) => reasons.map((r) => REVIEW_TEXT[r]).filter(Boolean)[0] ?? 'Check this against the PDF.'
const isBlankLine = (l) => LINE_FIELDS.every((f) => !String(l[f] ?? '').trim())

// Details read from a PDF -> editable strings, exactly as printed. Each line
// remembers which of its values were not found, and (for scans) which must be
// checked closely, so they can be highlighted.
function linesFromRead(fields, review) {
  return fields.line_items.map((l, i) => ({
    key: ++rowKey,
    ...Object.fromEntries(LINE_FIELDS.map((f) => [f, l[f] ?? ''])),
    missing: LINE_FIELDS.filter((f) => !l[f]),
    review: review?.line_items?.[i] ?? {},
  }))
}
function formFromRead(fields, review) {
  return {
    po_number: fields.po_number,
    po_date: fields.po_date,
    vendor_name: fields.vendor_name,
    total: fields.total,
    line_items: fields.line_items.length ? linesFromRead(fields, review) : [emptyLine()],
  }
}
const headerReview = (review) => Object.fromEntries(HEADER_FIELDS.filter((f) => review?.[f]?.length).map((f) => [f, review[f]]))
const reviewCount = (review) => Object.keys(headerReview(review)).length
  + (review?.line_items ?? []).reduce((n, l) => n + Object.keys(l).length, 0)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// Server PO -> editable strings
function formFromPo(po) {
  return {
    po_number: po.po_number ?? '',
    po_date: formatDate(po.po_date),
    vendor_name: po.vendor_name ?? '',
    total: paiseToRupeeString(po.total_paise),
    line_items: (po.line_items.length ? po.line_items : [null]).map((l) => l ? ({
      key: ++rowKey,
      sku: l.sku ?? '',
      description: l.description ?? '',
      quantity: l.quantity ?? '',
      unit_price: paiseToRupeeString(l.unit_price_paise),
      line_total: paiseToRupeeString(l.line_total_paise),
    }) : emptyLine()),
  }
}

// Editable strings -> what the API accepts. The date is typed as DD-MM-YYYY
// (or 15/11/2026, 15 Nov 2026…) and sent as YYYY-MM-DD.
function payloadFromForm(form) {
  const date = parseFlexibleDate(form.po_date)
  return {
    po_number: form.po_number,
    po_date: date.value ?? (form.po_date.trim() || null),
    vendor_name: form.vendor_name,
    total: form.total,
    line_items: form.line_items.map(({ sku, description, quantity, unit_price, line_total }) =>
      ({ sku, description, quantity, unit_price, line_total })),
  }
}

const sizeLabel = (bytes) => (bytes < 1024 * 1024 ? `${Math.ceil(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`)

// Create / edit a PO (your own DRAFT or REJECTED PO), and submit it.
export function PoEditor({ initialPo, onChanged, flash = '' }) {
  const isNew = !initialPo
  const navigate = useNavigate()
  const fileInput = useRef(null)

  const [po, setPo] = useState(initialPo)
  const [form, setForm] = useState(() => (initialPo ? formFromPo(initialPo) : emptyForm()))
  const [file, setFile] = useState(null)
  const [remark, setRemark] = useState('')
  const [busy, setBusy] = useState(null)               // null | 'save' | 'submit'
  const [serverError, setServerError] = useState(null) // { message, field }
  const [submitBlocked, setSubmitBlocked] = useState(false)
  const [notice, setNotice] = useState(flash)
  const [touched, setTouched] = useState(!isNew)

  // Reading the PDF to pre-fill the form. The server decides how it was read;
  // the receipt proves it when the same file is saved.
  const [reading, setReading] = useState(null)       // null | { status, message, missingCount, noLines }
  const [missing, setMissing] = useState(() => new Set()) // header fields not found in the PDF
  const [receipt, setReceipt] = useState(null)       // { file, value } for the file that was read
  const [readTotal, setReadTotal] = useState(null)   // total exactly as read (to spot later changes)
  const [dupWarning, setDupWarning] = useState(null)
  const [review, setReview] = useState({})           // header fields to check closely (scans): { field: [reasons] }
  const [scanResult, setScanResult] = useState(null) // a scan's result kept aside because the creator had typed
  const userEdited = useRef(false)                   // has the creator typed anything?
  const edits = useRef(0)                            // counts every change, to spot typing during a scan
  // Scans are read in the background (OCR). Each read gets a token: when the
  // creator picks another file or leaves, the old read is stopped and ignored.
  const readToken = useRef(0)
  const scanJob = useRef(null)                       // id of the OCR job on the server
  const stopScan = () => {
    readToken.current++
    const id = scanJob.current
    scanJob.current = null
    if (id) api(`/api/pos/extract/${id}`, { method: 'DELETE' }).catch(() => {})
  }
  // Leaving the page cancels a running scan: moving elsewhere in the app
  // (unmount), or closing / reloading the tab (pagehide; keepalive lets the
  // request finish after the page is gone).
  useEffect(() => {
    const onHide = () => {
      const id = scanJob.current
      if (id) fetch(`/api/pos/extract/${id}`, { method: 'DELETE', credentials: 'same-origin', keepalive: true }).catch(() => {})
    }
    window.addEventListener('pagehide', onHide)
    return () => { window.removeEventListener('pagehide', onHide); stopScan() }
  }, [])
  const pdfUrl = useMemo(() => (file ? URL.createObjectURL(file) : null), [file])
  useEffect(() => () => { if (pdfUrl) URL.revokeObjectURL(pdfUrl) }, [pdfUrl])

  // Live checks with the SAME code the server runs. Advisory only: the
  // server runs them again on save and on submit, on the stored values.
  const { checks, typedTotal } = useMemo(() => {
    const { po: typed, problems } = normalizePoInput(payloadFromForm(form), { dateParser: parseFlexibleDate })
    return { checks: runChecks(typed, problems), typedTotal: typed.total_paise }
  }, [form])

  const totalMismatch = checks.issues.some((i) => i.code === 'total_mismatch')
  const issueFor = (field) => {
    if (serverError?.field === field) return serverError.message
    if (field === 'po_number' && dupWarning) return dupWarning
    if (!touched) return null // don't shout at an empty new form
    return checks.issues.find((i) => i.field === field)?.message ?? null
  }
  const pdfError = serverError?.field === 'pdf' ? serverError.message : null

  function changed() {
    setTouched(true)
    setNotice('')
    userEdited.current = true
    edits.current++
  }
  function update(field, value) {
    setForm((f) => ({ ...f, [field]: value }))
    changed()
    setReview((r) => (r[field] ? Object.fromEntries(Object.entries(r).filter(([k]) => k !== field)) : r))
    if (serverError?.field === field) setServerError(null)
    if (field === 'po_number') setDupWarning(null)
  }
  function updateLine(index, field, value) {
    // Editing a value means the creator has checked it: its highlight goes.
    setForm((f) => ({ ...f, line_items: f.line_items.map((l, i) => (i === index ? { ...l, [field]: value, review: { ...l.review, [field]: undefined } } : l)) }))
    changed()
  }
  const addLine = () => { setForm((f) => ({ ...f, line_items: [...f.line_items, emptyLine()] })); changed() }
  const removeLine = (index) => {
    setForm((f) => ({ ...f, line_items: f.line_items.length > 1 ? f.line_items.filter((_, i) => i !== index) : [emptyLine()] }))
    changed()
  }

  function chooseFile(e) {
    const f = e.target.files?.[0] ?? null
    setNotice('')
    setServerError(null)
    if (f && f.size > MAX_PDF_BYTES) {
      setServerError({ field: 'pdf', message: 'The PDF must be 5 MB or smaller.' })
      e.target.value = ''
      setFile(null)
      return
    }
    if (f && f.type && f.type !== 'application/pdf') {
      setServerError({ field: 'pdf', message: 'Please choose a PDF file.' })
      e.target.value = ''
      setFile(null)
      return
    }
    stopScan()
    setFile(f)
    setReceipt(null)
    setMissing(new Set())
    setReview({})
    setScanResult(null)
    setDupWarning(null)
    if (!f) { setReading(null); return }
    // A new PO with nothing typed yet is filled straight away. Otherwise ask
    // first, so details the creator already entered aren't overwritten.
    if (isNew && !po && !userEdited.current) readPdf(f)
    else setReading({ status: 'offer' })
  }

  // When a PDF can't be read, empty the form: values still on screen would
  // belong to whatever was there before (e.g. an earlier PDF), not to this file.
  function clearForm() {
    setForm(emptyForm())
    setMissing(new Set())
    setReview({})
    setReceipt(null)
    setReadTotal(null)
    setDupWarning(null)
    setTouched(false)
    setSubmitBlocked(false)
    userEdited.current = false
  }

  // Asks the server to read a PDF. Digital PDFs answer at once; scans answer
  // "OCR started" and are asked about every couple of seconds until done.
  // Resolves with the final result, or null if this read was replaced or
  // cancelled in the meantime.
  async function extract(f, onProgress) {
    const token = ++readToken.current
    const body = new FormData()
    body.append('pdf', f)
    let d = await api('/api/pos/extract', { method: 'POST', body })
    let networkErrors = 0
    while (d.status === 'ocr_queued' || d.status === 'ocr_running') {
      if (token !== readToken.current) return null
      scanJob.current = d.job_id
      onProgress?.(d)
      await sleep(POLL_MS)
      if (token !== readToken.current) return null
      try {
        d = await api(`/api/pos/extract/${d.job_id}`)
        networkErrors = 0
      } catch (err) {
        if (err.status === 0 && ++networkErrors < 5) continue // a network blip: ask again
        throw err
      }
    }
    if (token !== readToken.current) return null
    scanJob.current = null
    return d
  }

  // The server refused the reading receipt (older than 8 hours, or not
  // verifiable). Read the same file again for a fresh receipt, keeping
  // everything the creator entered in the form.
  async function readAgainKeepingForm() {
    if (!file) return
    setServerError(null)
    setReading({ status: 'reading' })
    try {
      const d = await extract(file, (p) => setReading({ status: 'scanning', progress: p, again: true }))
      if (!d) return
      if (d.status === 'read') {
        setReceipt({ file, value: d.receipt })
        setReadTotal(d.fields.total)
        setReading({ status: 'refreshed' })
      } else {
        setReading({ status: d.status, message: d.message })
      }
    } catch (err) {
      setReading({ status: 'failed', message: err.message })
    }
  }

  // Puts a successful read into the form.
  function applyRead(d, f) {
    setForm(formFromRead(d.fields, d.review))
    setMissing(new Set(d.missing.filter((m) => !m.startsWith('line_items'))))
    setReview(headerReview(d.review))
    setReceipt({ file: f, value: d.receipt })
    setReadTotal(d.fields.total)
    setDupWarning(d.duplicate_po_number)
    setTouched(true) // show what the checks found in the values as read
    setNotice('')
    setScanResult(null)
    setReading({ status: 'read', method: d.method, missingCount: d.missing.length, noLines: d.missing.includes('line_items'), reviewCount: reviewCount(d.review) })
  }

  // A scan finished after the creator had started typing: fill only the
  // fields they left empty, never anything they entered.
  function fillEmptyFromScan() {
    const d = scanResult
    if (!d || !file) return
    const filled = []
    setForm((f) => {
      const next = { ...f }
      for (const k of HEADER_FIELDS) if (!f[k].trim() && d.fields[k]) { next[k] = d.fields[k]; filled.push(k) }
      if (f.line_items.every(isBlankLine) && d.fields.line_items.length) next.line_items = linesFromRead(d.fields, d.review)
      return next
    })
    const r = headerReview(d.review)
    setReview(Object.fromEntries(Object.entries(r).filter(([k]) => filled.includes(k))))
    setMissing(new Set(d.missing.filter((m) => !m.startsWith('line_items') && filled.includes(m))))
    if (filled.includes('po_number')) setDupWarning(d.duplicate_po_number)
    setReceipt({ file, value: d.receipt })
    setReadTotal(d.fields.total)
    setTouched(true)
    setScanResult(null)
    setReading({ status: 'read', method: d.method, partial: true, missingCount: 0, noLines: false, reviewCount: reviewCount(d.review) })
  }

  async function readPdf(f) {
    const editsBefore = edits.current
    const typedMeanwhile = () => edits.current !== editsBefore
    setReading({ status: 'reading' })
    setServerError(null)
    setDupWarning(null)
    setScanResult(null)
    try {
      const d = await extract(f, (p) => setReading({ status: 'scanning', progress: p }))
      if (!d) return // replaced by another file, or the creator left
      if (d.status === 'read') {
        // Something typed while the scan was being read is never overwritten.
        if (typedMeanwhile()) {
          setScanResult(d)
          setReading({ status: 'scan-kept' })
        } else {
          applyRead(d, f)
        }
      } else {
        // Nothing usable. Empty the form, unless the creator typed in it
        // while a scan was being read: that is theirs and stays.
        if (!typedMeanwhile()) clearForm()
        setReading({ status: d.status, message: d.message })
      }
    } catch (err) {
      scanJob.current = null
      if (!typedMeanwhile()) clearForm()
      if (err.status === 400 && err.field === 'pdf') {
        // Not usable at all (e.g. password-protected): it can't be saved either.
        setServerError({ field: 'pdf', message: err.message })
        setFile(null)
        if (fileInput.current) fileInput.current.value = ''
        setReading(null)
      } else {
        setReading({ status: 'failed', message: err.message })
      }
    }
  }

  // Saves the form (create or update). Returns the saved PO, or null on error.
  async function persist() {
    if (!form.po_number.trim()) { setServerError({ field: 'po_number', message: 'Enter the PO number to save a draft.' }); return null }
    if (isNew && !po && !file) { setServerError({ field: 'pdf', message: 'Attach the PO PDF to save a draft.' }); return null }
    const body = new FormData()
    body.append('data', JSON.stringify(payloadFromForm(form)))
    if (file) body.append('pdf', file)
    if (file && receipt?.file === file && receipt.value) body.append('extraction_receipt', receipt.value)
    try {
      const d = await api(po ? `/api/pos/${po.id}` : '/api/pos', { method: po ? 'PUT' : 'POST', body })
      setPo(d.po)
      setForm(formFromPo(d.po))
      setFile(null)
      setReceipt(null)
      setReading(null)
      setMissing(new Set())
      setReview({})
      setScanResult(null)
      stopScan()
      if (fileInput.current) fileInput.current.value = ''
      return d.po
    } catch (err) {
      setServerError({ field: err.field, message: err.message })
      return null
    }
  }

  async function saveDraft(e) {
    e.preventDefault()
    setTouched(true)
    setServerError(null)
    setSubmitBlocked(false)
    setBusy('save')
    const saved = await persist()
    setBusy(null)
    if (!saved) return
    const msg = saved.checks.ready_to_submit
      ? 'Draft saved. All checks pass: you can submit it for approval.'
      : 'Draft saved. Some details still need fixing before this PO can be submitted.'
    if (isNew && !po) navigate(`/pos/${saved.id}`, { replace: true, state: { flash: msg } })
    else { setNotice(msg); onChanged?.(saved) }
  }

  async function submit() {
    setTouched(true)
    setServerError(null)
    setNotice('')
    // Convenience: the server would refuse anyway (and re-checks the stored values).
    if (checks.issues.length > 0) { setSubmitBlocked(true); return }
    setSubmitBlocked(false)
    setBusy('submit')
    const saved = await persist() // always submit exactly what is on screen
    if (!saved) { setBusy(null); return }
    try {
      const d = await api(`/api/pos/${saved.id}/submit`, { method: 'POST', body: { remark } })
      const msg = 'Submitted for approval. The PO is now locked until an approver decides.'
      if (isNew && !po) navigate(`/pos/${saved.id}`, { replace: true, state: { flash: msg } })
      else onChanged?.(d.po) // parent switches to the read-only view
      if (!isNew || po) setNotice(msg)
    } catch (err) {
      if (err.status === 422) setSubmitBlocked(true)
      setServerError({ field: err.field, message: err.message })
      if (isNew && !po) navigate(`/pos/${saved.id}`, { replace: true, state: { flash: 'Draft saved, but it could not be submitted yet.' } })
    } finally {
      setBusy(null)
    }
  }

  const field = (name, label, props = {}) => {
    const notFound = missing.has(name) && !form[name].trim()
    const issue = notFound ? null : issueFor(name)
    const check = !notFound && review[name]?.length ? reviewText(review[name]) : null
    return (
      <div className="field">
        <label htmlFor={name}>{label}</label>
        <input id={name} value={form[name]} onChange={(e) => update(name, e.target.value)}
          aria-invalid={!!issue || notFound} aria-describedby={issue || notFound || check ? `${name}-issue` : undefined}
          className={notFound ? 'missing' : issue ? 'invalid' : check ? 'review' : ''} {...props} />
        {notFound && <p id={`${name}-issue`} className="field-missing">Not found in the PDF. Please fill this in.</p>}
        {issue && <p id={`${name}-issue`} className="field-issue">{issue}</p>}
        {check && <p id={issue ? undefined : `${name}-issue`} className="field-review">{check}</p>}
      </div>
    )
  }

  // Total as read from the PDF (this reading, or the one stored with the PO).
  const pdfTotalPaise = receipt && readTotal !== null
    ? (parseMoney(readTotal).value ?? null)
    : (!file ? po?.extracted_total_paise ?? null : null)
  const totalChangedFromPdf = pdfTotalPaise !== null && typedTotal !== pdfTotalPaise
  const busyReading = reading?.status === 'reading'

  const resubmit = po?.status === 'REJECTED'

  return (
    <>
      <div className="section-head">
        <h1>{po ? `PO ${po.po_number}` : 'New purchase order'}</h1>
        {po && <StatusBadge status={po.status} />}
      </div>
      {po && <RejectionNotice rejection={po.rejection} canEdit />}
      {notice && <p className="success" role="status">{notice}</p>}

      <form onSubmit={saveDraft} noValidate>
        <div className="card">
          <h2>PO document</h2>
          {po && (
            <p className="pdf-row">
              Current PDF: <strong>{po.pdf.filename}</strong> <span className="muted">({sizeLabel(po.pdf.size_bytes)})</span>{' '}
              <OpenPdfButton po={po} />
            </p>
          )}
          <div className="field">
            <label htmlFor="pdf">{po ? 'Replace PDF (optional)' : 'PO PDF (required, max 5 MB)'}</label>
            <input id="pdf" ref={fileInput} type="file" accept="application/pdf,.pdf" onChange={chooseFile}
              className={pdfError ? 'invalid' : ''} aria-invalid={!!pdfError} />
            {file && (
              <p className="muted small">
                Selected: {file.name} ({sizeLabel(file.size)}). It will be saved when you save or submit.{' '}
                {pdfUrl && <a href={pdfUrl} target="_blank" rel="noopener noreferrer">View selected PDF ↗</a>}
              </p>
            )}
            {pdfError && <p className="field-issue">{pdfError}</p>}
          </div>
          {reading?.status === 'reading' && <p className="reading-pdf" role="status">Reading the PDF… this takes a few seconds.</p>}
          {reading?.status === 'scanning' && (
            <div className="reading-pdf scanning" role="status">
              <strong>{SCAN_MESSAGE}</strong>
              <span className="small">
                {reading.progress?.status === 'ocr_queued' && reading.progress.waiting_for > 0
                  ? ` Waiting for ${reading.progress.waiting_for} other scanned ${reading.progress.waiting_for === 1 ? 'PDF' : 'PDFs'} to finish first.`
                  : reading.progress?.pages > 1 ? ` Page ${reading.progress.page} of ${reading.progress.pages}.` : ''}
                {!reading.again && ' You can type the details yourself in the meantime: nothing you enter will be overwritten.'}
              </span>
            </div>
          )}
          {reading?.status === 'scan-kept' && scanResult && (
            <div className="read-offer" role="status">
              <p><strong>The scan has been read.</strong> You had already started typing, so nothing in the form was changed.</p>
              <button type="button" className="secondary" onClick={fillEmptyFromScan}>Fill the empty fields from the scan</button>
              <span className="small muted"> Only fields you left empty are filled. {SCAN_READ_MESSAGE}</span>
            </div>
          )}
          {reading?.status === 'offer' && file && (
            <div className="read-offer">
              <button type="button" className="secondary" onClick={() => readPdf(file)}>Fill the form from this PDF</button>
              <span className="small muted"> Replaces what is in the form below with the details read from the PDF.</span>
            </div>
          )}
          {reading?.status === 'read' && reading.method === 'ocr' && (
            <div className="read-notice scan-notice" role="status">
              <strong>{SCAN_READ_MESSAGE}</strong>{' '}
              {reading.partial ? 'Only the fields you had left empty were filled. ' : ''}
              {reading.reviewCount > 0 && <>{reading.reviewCount} {reading.reviewCount === 1 ? 'value the scan was unsure of is' : 'values the scan was unsure of are'} highlighted in orange. </>}
              {reading.missingCount > 0 && <>{reading.missingCount} {reading.missingCount === 1 ? 'value was' : 'values were'} not found and {reading.missingCount === 1 ? 'is' : 'are'} highlighted in yellow. </>}
              Nothing is submitted until you click “{resubmit ? 'Save & resubmit' : 'Save & submit for approval'}”.
            </div>
          )}
          {reading?.status === 'read' && reading.method !== 'ocr' && (
            <div className="read-notice" role="status">
              <strong>Details read from the PDF.</strong> Check every value against the PDF before saving: nothing
              is submitted until you click “{resubmit ? 'Save & resubmit' : 'Save & submit for approval'}”.
              {reading.missingCount > 0 && <> {reading.missingCount} {reading.missingCount === 1 ? 'value was' : 'values were'} not found and {reading.missingCount === 1 ? 'is' : 'are'} highlighted in yellow.</>}
            </div>
          )}
          {reading?.status === 'refreshed' && (
            <p className="read-notice" role="status">The PDF was read again. Everything you entered was kept, so you can save now.</p>
          )}
          {(reading?.status === 'unreadable' || reading?.status === 'failed') && (
            <p className="notice" role="status">{reading.message}</p>
          )}
        </div>

        {/* Locked while the PDF is being read, so the result can't overwrite
            (or, if unreadable, wipe) something typed in the meantime. */}
        <fieldset className="plain" disabled={busyReading} aria-busy={busyReading}>
        <div className="card">
          <h2>PO details</h2>
          <div className="grid">
            {field('po_number', 'PO number *', { placeholder: 'PO-2026-001', autoComplete: 'off' })}
            {field('po_date', 'PO date', { placeholder: 'DD-MM-YYYY', inputMode: 'numeric' })}
            {field('vendor_name', 'Vendor')}
            {field('total', 'PO total (₹)', { placeholder: '1,24,500.00', inputMode: 'decimal' })}
          </div>
        </div>

        <div className="card">
          <h2>Line items</h2>
          {reading?.status === 'read' && reading.noLines && form.line_items.every((l) => LINE_FIELDS.every((f) => !l[f].trim())) && (
            <p className="field-missing">No line items were found in the PDF. Add them by hand from the PDF.</p>
          )}
          {issueFor('line_items') && <p className="field-issue">{issueFor('line_items')}</p>}
          <table className="table lines">
            <thead>
              <tr>
                <th>#</th><th>SKU</th><th>Description</th>
                <th className="num">Qty</th><th className="num">Unit price (₹)</th><th className="num">Line total (₹)</th><th></th>
              </tr>
            </thead>
            <tbody>
              {form.line_items.map((l, i) => {
                const cell = (name, props = {}) => {
                  const notFound = l.missing?.includes(name) && !l[name].trim()
                  const issue = notFound ? null : issueFor(`line_items[${i}].${name}`)
                  const check = !notFound && l.review?.[name]?.length ? reviewText(l.review[name]) : null
                  return (
                    <td>
                      <input aria-label={`Line ${i + 1} ${name.replace('_', ' ')}`} value={l[name]}
                        onChange={(e) => updateLine(i, name, e.target.value)}
                        className={notFound ? 'missing' : issue ? 'invalid' : check ? 'review' : ''}
                        aria-invalid={!!issue || notFound} title={check ?? undefined} {...props} />
                      {notFound && <span className="cell-missing">Not found in PDF</span>}
                      {issue && <span className="cell-issue">{issue.replace(/^Line \d+: /, '')}</span>}
                      {check && !issue && <span className="cell-review">Check this</span>}
                    </td>
                  )
                }
                return (
                  <tr key={l.key}>
                    <td className="muted">{i + 1}</td>
                    {cell('sku', { style: { width: '7rem' } })}
                    {cell('description')}
                    {cell('quantity', { inputMode: 'decimal', style: { width: '6rem' } })}
                    {cell('unit_price', { inputMode: 'decimal', style: { width: '8rem' } })}
                    {cell('line_total', { inputMode: 'decimal', style: { width: '9rem' } })}
                    <td><button type="button" className="link danger" onClick={() => removeLine(i)} aria-label={`Remove line ${i + 1}`}>Remove</button></td>
                  </tr>
                )
              })}
            </tbody>
          </table>
          <button type="button" className="secondary" onClick={addLine}>+ Add line</button>
        </div>

        <div className="card summary">
          <h2>Checks</h2>
          <dl>
            <dt>Sum of line totals</dt>
            <dd>{checks.calculated_total_paise !== null ? formatINR(checks.calculated_total_paise) : <span className="muted">—</span>}</dd>
            <dt>PO total</dt>
            <dd>{typedTotal !== null ? formatINR(typedTotal) : <span className="muted">—</span>}</dd>
            <dt>Totals match</dt>
            <dd>
              {checks.totals_match === true && <span className="ok">✓ Yes (within ₹1)</span>}
              {checks.totals_match === false && <span className="bad">✗ No</span>}
              {checks.totals_match === null && <span className="muted">{checks.line_items_checked ? 'Not checked yet' : 'Line items not checked'}</span>}
            </dd>
          </dl>
          {totalChangedFromPdf && (
            <p className="small notice">
              The total read from the PDF was <strong>{formatINR(pdfTotalPaise)}</strong>. You entered a different total, so the
              approver will see both.
            </p>
          )}
          {totalMismatch && (
            <div className="mismatch" role="alert">
              <strong>The PO total doesn’t match the line items.</strong>
              <p>
                Compare the values with the PDF. If you typed something wrong, correct the line items or the total.
                If the PDF itself is wrong (its lines don’t add up to its printed total), don’t submit it:
                get a corrected PO from the brand team and upload that PDF instead.
              </p>
            </div>
          )}
          {checks.issues.length === 0 ? (
            <p className="ok">✓ All checks pass. This PO is ready to submit.</p>
          ) : (
            <>
              <p className={submitBlocked ? 'bad' : 'muted'}>
                {submitBlocked
                  ? 'This PO can’t be submitted yet. Fix the highlighted fields:'
                  : `${checks.issues.length} ${checks.issues.length === 1 ? 'thing needs' : 'things need'} fixing before this PO can be submitted. You can still save it as a draft.`}
              </p>
              <ul className="issues">{checks.issues.map((i) => <li key={i.field + i.code}>{i.message}</li>)}</ul>
            </>
          )}
        </div>

        <div className="card">
          <h2>{resubmit ? 'Resubmit for approval' : 'Submit for approval'}</h2>
          <label htmlFor="submit-remark">Note for the approver (optional)</label>
          <textarea id="submit-remark" rows={2} maxLength={1000} value={remark} onChange={(e) => setRemark(e.target.value)}
            placeholder={resubmit ? 'e.g. Corrected the unit price as requested' : ''} />
          <p className="small muted">Submitting saves your changes and locks the PO until an approver decides.</p>
        </div>

        </fieldset>

        {serverError?.field === 'extraction_receipt' ? (
          <div className="error" role="alert">
            {serverError.message}{' '}
            {file && <button type="button" className="secondary" onClick={readAgainKeepingForm}>Read the PDF again</button>}
            <p className="small muted">Reading it again keeps everything you entered in the form.</p>
          </div>
        ) : serverError && <p className="error" role="alert">{serverError.message}</p>}

        <div className="actions">
          <button type="submit" className="secondary" disabled={!!busy || busyReading}>{busy === 'save' ? 'Saving…' : 'Save draft'}</button>
          <button type="button" disabled={!!busy || busyReading} onClick={submit}>
            {busy === 'submit' ? 'Submitting…' : resubmit ? 'Save & resubmit' : 'Save & submit for approval'}
          </button>
        </div>
      </form>

      {po && <History history={po.history} />}
    </>
  )
}
