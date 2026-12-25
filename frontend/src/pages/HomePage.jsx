import { useCallback, useEffect, useRef, useState } from 'react'
import { Link, useNavigate } from 'react-router'
import { useAuth } from '../auth/AuthContext.jsx'
import { api } from '../api.js'
import { formatDate, formatINR, formatDateTime } from '../format.js'
import { Layout, StatusBadge } from '../components/Layout.jsx'
import { Loading, ErrorState, Empty } from '../components/States.jsx'
import { useLiveRefresh, LIST_REFRESH_MS } from '../live.js'

// Loads a list, keeps it fresh in the background, and exposes
// { data, error, retry, isNew(id) }. isNew marks rows that appeared since the
// screen was opened (e.g. a PO someone just submitted).
function useList(path, enabled) {
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  const [n, setN] = useState(0)
  const firstIds = useRef(null)
  useEffect(() => {
    if (!enabled) return
    let cancelled = false
    api(path)
      .then((d) => { if (!cancelled) { setData(d.pos); setError(null) } })
      .catch((e) => { if (!cancelled) setError(e.message) })
    return () => { cancelled = true }
  }, [path, enabled, n])
  useEffect(() => {
    if (data && !firstIds.current) firstIds.current = new Set(data.map((p) => p.id))
  }, [data])
  // Background refresh: on failure keep the current rows (no flashing error).
  useLiveRefresh(async () => {
    const d = await api(path)
    setData(d.pos)
    setError(null)
  }, { intervalMs: LIST_REFRESH_MS, enabled: enabled && data !== null })
  const retry = useCallback(() => { setError(null); setData(null); setN((x) => x + 1) }, [])
  const isNew = useCallback((id) => !!firstIds.current && !firstIds.current.has(id), [])
  return { data, error, retry, isNew }
}

const money = (p) => (p !== null && p !== undefined ? formatINR(p) : <span className="muted">—</span>)

export function HomePage() {
  const { user } = useAuth()
  const navigate = useNavigate()
  const queue = useList('/api/approvals', user.isApprover)
  const mine = useList('/api/pos', user.isCreator)

  return (
    <Layout>
      {user.isApprover && (
        <section>
          <div className="section-head">
            <h1>Waiting for your approval</h1>
            {queue.data && <span className="muted">{queue.data.length} PO{queue.data.length === 1 ? '' : 's'} · oldest first · updates automatically</span>}
          </div>
          {queue.error && <ErrorState message={queue.error} onRetry={queue.retry} />}
          {!queue.data && !queue.error && <Loading />}
          {queue.data && queue.data.length === 0 && <Empty><p>Nothing is waiting for your decision. 🎉</p></Empty>}
          {queue.data && queue.data.length > 0 && (
            <table className="table">
              <thead>
                <tr><th>Submitted</th><th>PO number</th><th>Vendor</th><th className="num">Total</th><th>Lines</th><th>Created by</th></tr>
              </thead>
              <tbody>
                {queue.data.map((p) => (
                  <tr key={p.id} className="clickable" onClick={() => navigate(`/pos/${p.id}`)}>
                    <td>{formatDateTime(p.submitted_at)}</td>
                    <td>
                      <Link to={`/pos/${p.id}`}>{p.po_number}</Link>
                      {queue.isNew(p.id) && <span className="pill-new" title="Arrived since you opened this page">New</span>}
                    </td>
                    <td>{p.vendor_name || <span className="muted">—</span>}</td>
                    <td className="num">{money(p.total_paise)}</td>
                    <td>{p.line_count}</td>
                    <td>{p.creator_full_name || p.creator_username}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
      )}

      {user.isCreator && (
        <section className={user.isApprover ? 'spaced' : ''}>
          <div className="section-head">
            <h1>My purchase orders</h1>
            <Link to="/pos/new" className="button">+ New purchase order</Link>
          </div>
          {mine.error && <ErrorState message={mine.error} onRetry={mine.retry} />}
          {!mine.data && !mine.error && <Loading />}
          {mine.data && mine.data.length === 0 && (
            <Empty>
              <p>You haven't created any purchase orders yet.</p>
              <Link to="/pos/new" className="button">Create your first PO</Link>
            </Empty>
          )}
          {mine.data && mine.data.length > 0 && (
            <table className="table">
              <thead>
                <tr><th>PO number</th><th>PO date</th><th>Vendor</th><th className="num">Total</th><th>Lines</th><th>Status</th></tr>
              </thead>
              <tbody>
                {mine.data.map((p) => (
                  <tr key={p.id} className="clickable" onClick={() => navigate(`/pos/${p.id}`)}>
                    <td><Link to={`/pos/${p.id}`}>{p.po_number}</Link></td>
                    <td>{formatDate(p.po_date) || <span className="muted">—</span>}</td>
                    <td>{p.vendor_name || <span className="muted">—</span>}</td>
                    <td className="num">{money(p.total_paise)}</td>
                    <td>{p.line_count}</td>
                    <td>
                      <StatusBadge status={p.status} />
                      {p.status === 'REJECTED' && <span className="small bad"> needs changes</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
      )}
    </Layout>
  )
}
