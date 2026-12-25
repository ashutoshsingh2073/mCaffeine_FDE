import { formatDate, formatINR, formatDateTime, ACTION_LABELS, METHOD_LABELS } from '../format.js'

const who = (u) => (u.full_name ? `${u.full_name} (${u.username})` : u.username)

export function RejectionNotice({ rejection, canEdit }) {
  if (!rejection) return null
  return (
    <div className="notice danger-notice" role="status">
      <strong>Rejected by {who(rejection.by)} on {formatDateTime(rejection.at)}</strong>
      <p className="reason">Reason: “{rejection.reason}”</p>
      {canEdit && <p className="small">Fix the PO below (or upload the correct PDF), then submit it again.</p>}
    </div>
  )
}

export function OpenPdfButton({ po }) {
  return (
    <a className="button secondary" href={`/api/pos/${po.id}/pdf`} target="_blank" rel="noopener noreferrer">
      Open original PDF ↗
    </a>
  )
}

export function PoDetails({ po }) {
  return (
    <div className="card">
      <h2>PO details</h2>
      <dl className="details">
        <dt>PO number</dt><dd>{po.po_number}</dd>
        <dt>PO date</dt><dd>{formatDate(po.po_date) || <span className="muted">—</span>}</dd>
        <dt>Vendor</dt><dd>{po.vendor_name || <span className="muted">—</span>}</dd>
        <dt>PO total</dt>
        <dd className="strong">
          {po.total_paise !== null ? formatINR(po.total_paise) : <span className="muted">—</span>}
          {po.total_changed_from_pdf && <span className="small changed-tag"> entered by the creator</span>}
        </dd>
        {po.total_changed_from_pdf && (
          <>
            <dt>Total read from PDF</dt>
            <dd>
              <span className="pdf-total">{formatINR(po.extracted_total_paise)}</span>
              <p className="small notice changed-notice">
                The creator changed the total that was read from the PDF. Compare both with the original PDF before deciding.
              </p>
            </dd>
          </>
        )}
        <dt>Created by</dt><dd>{who(po.created_by)}</dd>
        {po.submitted_at && (<><dt>Last submitted</dt><dd>{formatDateTime(po.submitted_at)}</dd></>)}
        <dt>Entry method</dt><dd>{METHOD_LABELS[po.extraction_method] ?? po.extraction_method}</dd>
        <dt>Original PDF</dt><dd>{po.pdf.filename}</dd>
      </dl>
    </div>
  )
}

export function LineItemsTable({ po }) {
  const { checks } = po
  return (
    <div className="card">
      <h2>Line items</h2>
      {po.line_items.length === 0 ? (
        <p className="muted">No line items. (Line items not checked.)</p>
      ) : (
        <table className="table">
          <thead>
            <tr><th>#</th><th>SKU</th><th>Description</th><th className="num">Qty</th><th className="num">Unit price</th><th className="num">Line total</th></tr>
          </thead>
          <tbody>
            {po.line_items.map((l, i) => (
              <tr key={i}>
                <td className="muted">{i + 1}</td>
                <td>{l.sku || '—'}</td>
                <td>{l.description || '—'}</td>
                <td className="num">{l.quantity ?? '—'}</td>
                <td className="num">{l.unit_price_paise !== null ? formatINR(l.unit_price_paise) : '—'}</td>
                <td className="num">{l.line_total_paise !== null ? formatINR(l.line_total_paise) : '—'}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <td colSpan={5} className="num">Sum of line totals</td>
              <td className="num strong">{checks.calculated_total_paise !== null ? formatINR(checks.calculated_total_paise) : '—'}</td>
            </tr>
          </tfoot>
        </table>
      )}
      <p className={checks.totals_match ? 'ok' : checks.totals_match === false ? 'bad' : 'muted'}>
        {checks.totals_match === true && '✓ Line items add up to the PO total.'}
        {checks.totals_match === false && '✗ Line items do not add up to the PO total.'}
        {checks.totals_match === null && 'Totals not checked.'}
      </p>
    </div>
  )
}

export function History({ history }) {
  return (
    <div className="card">
      <h2>History</h2>
      {history.length === 0 ? (
        <p className="muted">No actions yet. This PO hasn't been submitted.</p>
      ) : (
        <ol className="history">
          {history.map((h) => (
            <li key={h.id} className={`history-${h.action.toLowerCase()}`}>
              <div><strong>{ACTION_LABELS[h.action] ?? h.action}</strong> by {who(h.by)}</div>
              <div className="muted small">{formatDateTime(h.at)} · {h.from_status} → {h.to_status}</div>
              {h.remark && <div className="remark">{h.action === 'REJECT' ? 'Reason: ' : 'Remark: '}“{h.remark}”</div>}
            </li>
          ))}
        </ol>
      )}
    </div>
  )
}
