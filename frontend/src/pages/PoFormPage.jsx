import { useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router'
import {
  normalizePoInput, runChecks, parseFlexibleDate, formatDate, formatINR, paiseToRupeeString,
} from '@po-checks'
import { api } from '../api.js'
import { Layout, StatusBadge } from '../components/Layout.jsx'

const MAX_PDF_BYTES = 5 * 1024 * 1024
let rowKey = 0
const emptyLine = () => ({ key: ++rowKey, sku: '', description: '', quantity: '', unit_price: '', line_total: '' })
const emptyForm = () => ({ po_number: '', po_date: '', vendor_name: '', total: '', line_items: [emptyLine()] })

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
// (or 15/11/2026, 15 Nov 2026...) and sent as YYYY-MM-DD.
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

export function PoFormPage() {
  const { id } = useParams()
  const isNew = !id
  const navigate = useNavigate()
  const fileInput = useRef(null)

  const [po, setPo] = useState(null)          // last saved version from the server
  const [form, setForm] = useState(emptyForm)
  const [file, setFile] = useState(null)
  const [loadError, setLoadError] = useState('')
  const [saving, setSaving] = useState(false)
  const [serverError, setServerError] = useState(null) // { message, field }
  const [saved, setSaved] = useState('')
  const [touched, setTouched] = useState(false)

  // A new PO starts from emptyForm (initial state); an existing one is loaded.
  useEffect(() => {
    if (isNew) return
    api(`/api/pos/${id}`)
      .then((d) => { setPo(d.po); setForm(formFromPo(d.po)) })
      .catch((e) => setLoadError(e.status === 404 ? 'This purchase order does not exist, or you do not have access to it.' : e.message))
  }, [id, isNew])

  const readOnly = !isNew && po && !po.permissions.can_edit

  // Live checks with the SAME code the server runs. Advisory only: the
  // server runs them again on save and will on submit.
  const { checks, typedTotal } = useMemo(() => {
    const { po: typed, problems } = normalizePoInput(payloadFromForm(form), { dateParser: parseFlexibleDate })
    return { checks: runChecks(typed, problems), typedTotal: typed.total_paise }
  }, [form])

  const issueFor = (field) => {
    if (serverError?.field === field) return serverError.message
    if (!touched && isNew) return null // don't shout at an empty new form
    return checks.issues.find((i) => i.field === field)?.message ?? null
  }

  const pdfError = serverError?.field === 'pdf' ? serverError.message : null

  function update(field, value) {
    setForm((f) => ({ ...f, [field]: value }))
    setTouched(true)
    setSaved('')
    if (serverError?.field === field) setServerError(null)
  }
  function updateLine(index, field, value) {
    setForm((f) => ({ ...f, line_items: f.line_items.map((l, i) => (i === index ? { ...l, [field]: value } : l)) }))
    setTouched(true)
    setSaved('')
  }
  const addLine = () => { setForm((f) => ({ ...f, line_items: [...f.line_items, emptyLine()] })); setTouched(true) }
  const removeLine = (index) => {
    setForm((f) => ({ ...f, line_items: f.line_items.length > 1 ? f.line_items.filter((_, i) => i !== index) : [emptyLine()] }))
    setTouched(true)
  }

  function chooseFile(e) {
    const f = e.target.files?.[0] ?? null
    setSaved('')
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
    setFile(f)
  }

  async function save(e) {
    e.preventDefault()
    setTouched(true)
    setServerError(null)
    setSaved('')
    if (!form.po_number.trim()) { setServerError({ field: 'po_number', message: 'Enter the PO number to save a draft.' }); return }
    if (isNew && !file) { setServerError({ field: 'pdf', message: 'Attach the PO PDF to save a draft.' }); return }

    const body = new FormData()
    body.append('data', JSON.stringify(payloadFromForm(form)))
    if (file) body.append('pdf', file)

    setSaving(true)
    try {
      const d = await api(isNew ? '/api/pos' : `/api/pos/${id}`, { method: isNew ? 'POST' : 'PUT', body })
      setPo(d.po)
      setForm(formFromPo(d.po))
      setFile(null)
      if (fileInput.current) fileInput.current.value = ''
      const msg = d.po.checks.ready_to_submit
        ? 'Draft saved. All checks pass.'
        : 'Draft saved. Some details still need fixing before this PO can be submitted.'
      setSaved(msg)
      if (isNew) navigate(`/pos/${d.po.id}`, { replace: true })
    } catch (err) {
      setServerError({ field: err.field, message: err.message })
    } finally {
      setSaving(false)
    }
  }

  if (loadError) {
    return <Layout><p className="error" role="alert">{loadError}</p><Link to="/">← Back to my POs</Link></Layout>
  }
  if (!isNew && !po) return <Layout><p className="muted">Loading…</p></Layout>

  const field = (name, label, props = {}) => {
    const issue = issueFor(name)
    return (
      <div className="field">
        <label htmlFor={name}>{label}</label>
        <input id={name} value={form[name]} onChange={(e) => update(name, e.target.value)} disabled={readOnly}
          aria-invalid={!!issue} aria-describedby={issue ? `${name}-issue` : undefined}
          className={issue ? 'invalid' : ''} {...props} />
        {issue && <p id={`${name}-issue`} className="field-issue">{issue}</p>}
      </div>
    )
  }

  return (
    <Layout>
      <Link to="/">← Back to my POs</Link>
      <div className="section-head">
        <h1>{isNew ? 'New purchase order' : `PO ${po.po_number}`}</h1>
        {po && <StatusBadge status={po.status} />}
      </div>
      {po && <p className="muted small">Entry method: {po.extraction_method === 'manual' ? 'Entered manually' : po.extraction_method}</p>}
      {readOnly && <p className="notice">This PO is {po.status.toLowerCase()} and can't be edited.</p>}

      <form onSubmit={save} noValidate>
        <div className="card">
          <h2>PO document</h2>
          {po && (
            <p>
              Current PDF: <strong>{po.pdf.filename}</strong> <span className="muted">({sizeLabel(po.pdf.size_bytes)})</span>{' '}
              <a href={`/api/pos/${po.id}/pdf`} target="_blank" rel="noopener noreferrer">Open PDF ↗</a>
            </p>
          )}
          {!readOnly && (
            <div className="field">
              <label htmlFor="pdf">{po ? 'Replace PDF (optional)' : 'PO PDF (required, max 5 MB)'}</label>
              <input id="pdf" ref={fileInput} type="file" accept="application/pdf,.pdf" onChange={chooseFile}
                className={pdfError ? 'invalid' : ''} aria-invalid={!!pdfError} />
              {file && <p className="muted small">Selected: {file.name} ({sizeLabel(file.size)})</p>}
              {pdfError && <p className="field-issue">{pdfError}</p>}
            </div>
          )}
        </div>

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
                  const issue = issueFor(`line_items[${i}].${name}`)
                  return (
                    <td>
                      <input aria-label={`Line ${i + 1} ${name.replace('_', ' ')}`} value={l[name]} disabled={readOnly}
                        onChange={(e) => updateLine(i, name, e.target.value)} className={issue ? 'invalid' : ''}
                        aria-invalid={!!issue} title={issue ?? undefined} {...props} />
                      {issue && <span className="cell-issue">{issue.replace(/^Line \d+: /, '')}</span>}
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
                    <td>{!readOnly && <button type="button" className="link danger" onClick={() => removeLine(i)} aria-label={`Remove line ${i + 1}`}>Remove</button>}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
          {!readOnly && <button type="button" className="secondary" onClick={addLine}>+ Add line</button>}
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
          {checks.issues.length === 0 ? (
            <p className="ok">✓ All checks pass. This PO is ready to submit.</p>
          ) : (
            <>
              <p className="muted">
                {checks.issues.length} {checks.issues.length === 1 ? 'thing needs' : 'things need'} fixing before this PO can be submitted.
                You can still save it as a draft.
              </p>
              <ul className="issues">{checks.issues.map((i) => <li key={i.field + i.code}>{i.message}</li>)}</ul>
            </>
          )}
        </div>

        {serverError && <p className="error" role="alert">{serverError.message}</p>}
        {saved && <p className="success" role="status">{saved}</p>}

        {!readOnly && (
          <div className="actions">
            <button type="submit" disabled={saving}>{saving ? 'Saving…' : 'Save draft'}</button>
            <Link to="/" className="button secondary">Cancel</Link>
          </div>
        )}
      </form>
    </Layout>
  )
}
