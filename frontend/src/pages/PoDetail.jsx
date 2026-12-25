import { useState } from 'react'
import { api } from '../api.js'
import { useAuth } from '../auth/AuthContext.jsx'
import { StatusBadge } from '../components/Layout.jsx'
import { PoDetails, LineItemsTable, History, RejectionNotice, OpenPdfButton } from '../components/PoParts.jsx'

// Read-only view: approvers, and creators once a PO is submitted/approved.
// Approve/Reject appear only when the server says this user may decide
// (permissions.can_decide). That is convenience: the server re-checks.
export function PoDetail({ po, onChanged, onStale, onReload, flash, liveNotice }) {
  const { user } = useAuth()
  const [mode, setMode] = useState(null) // null | 'approve' | 'reject'
  const [remark, setRemark] = useState('')
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const [done, setDone] = useState(flash)

  async function decide(decision) {
    setError(null)
    if (decision === 'reject' && !reason.trim()) {
      setError({ field: 'reason', message: 'Please give a reason for the rejection.' })
      return
    }
    setBusy(true)
    try {
      const d = await api(`/api/pos/${po.id}/${decision}`, {
        method: 'POST',
        body: decision === 'reject' ? { reason } : { remark },
      })
      setMode(null)
      setDone(decision === 'approve' ? 'PO approved.' : 'PO rejected. The creator will see your reason.')
      onChanged(d.po)
    } catch (err) {
      if (err.status === 409) {
        // Someone decided it first. Fetch the current PO so the buttons go
        // away by themselves; offer a manual reload only if that fails.
        setMode(null)
        try {
          onStale((await api(`/api/pos/${po.id}`)).po)
          setError(null)
        } catch {
          setError({ message: err.message, reload: true })
        }
      } else {
        setError({ field: err.field, message: err.message })
      }
    } finally {
      setBusy(false)
    }
  }

  const waiting = po.status === 'SUBMITTED'

  return (
    <>
      <div className="section-head">
        <h1>PO {po.po_number}</h1>
        <StatusBadge status={po.status} />
      </div>
      {done && <p className="success" role="status">{done}</p>}
      {liveNotice && <p className="live-notice" role="status">{liveNotice}</p>}
      <RejectionNotice rejection={po.rejection} />
      {waiting && !po.permissions.can_decide && (
        <p className="notice">
          {po.created_by.id !== user.id
            ? 'This PO is waiting for an approver.'
            : user.isApprover
              ? 'You created this PO, so another approver has to decide it. It is locked until then.'
              : 'Submitted. This PO is locked while it waits for an approver’s decision.'}
        </p>
      )}
      {po.status === 'APPROVED' && <p className="notice ok-notice">This PO is approved. Approved POs are final.</p>}

      <div className="toolbar"><OpenPdfButton po={po} /></div>

      <PoDetails po={po} />
      <LineItemsTable po={po} />

      {po.permissions.can_decide && (
        <div className="card decision">
          <h2>Your decision</h2>
          {mode === null && (
            <div className="actions">
              <button type="button" className="approve" onClick={() => { setMode('approve'); setError(null) }}>Approve</button>
              <button type="button" className="reject" onClick={() => { setMode('reject'); setError(null) }}>Reject</button>
            </div>
          )}
          {mode === 'approve' && (
            <>
              <label htmlFor="remark">Remark (optional)</label>
              <textarea id="remark" rows={2} maxLength={1000} value={remark} onChange={(e) => setRemark(e.target.value)} />
              <p className="small muted">Approving is final: the PO can't be changed afterwards.</p>
              <div className="actions">
                <button type="button" className="approve" disabled={busy} onClick={() => decide('approve')}>{busy ? 'Approving…' : 'Confirm approval'}</button>
                <button type="button" className="secondary" disabled={busy} onClick={() => setMode(null)}>Cancel</button>
              </div>
            </>
          )}
          {mode === 'reject' && (
            <>
              <label htmlFor="reason">Reason for rejection (required)</label>
              <textarea id="reason" rows={3} maxLength={1000} value={reason} autoFocus
                onChange={(e) => { setReason(e.target.value); if (error?.field === 'reason') setError(null) }}
                className={error?.field === 'reason' ? 'invalid' : ''} aria-invalid={error?.field === 'reason'}
                placeholder="e.g. Unit price for MC-001 should be ₹115 as per the rate contract" />
              {error?.field === 'reason' && <p className="field-issue">{error.message}</p>}
              <div className="actions">
                <button type="button" className="reject" disabled={busy} onClick={() => decide('reject')}>{busy ? 'Rejecting…' : 'Confirm rejection'}</button>
                <button type="button" className="secondary" disabled={busy} onClick={() => setMode(null)}>Cancel</button>
              </div>
            </>
          )}
          {error && !error.field && (
            <div className="error" role="alert">
              {error.message}{' '}
              {error.reload && <button type="button" className="link" onClick={onReload}>Reload</button>}
            </div>
          )}
        </div>
      )}

      <History history={po.history} />
    </>
  )
}
