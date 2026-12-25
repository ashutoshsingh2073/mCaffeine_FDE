import { useEffect, useState } from 'react'
import { Link, useNavigate } from 'react-router'
import { formatDate, formatINR } from '@po-checks'
import { useAuth } from '../auth/AuthContext.jsx'
import { api } from '../api.js'
import { Layout, StatusBadge } from '../components/Layout.jsx'

export function HomePage() {
  const { user } = useAuth()
  const navigate = useNavigate()
  const [pos, setPos] = useState(null)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!user.isCreator) return
    api('/api/pos').then((d) => setPos(d.pos)).catch((e) => setError(e.message))
  }, [user.isCreator])

  return (
    <Layout>
      {user.isCreator ? (
        <section>
          <div className="section-head">
            <h1>My purchase orders</h1>
            <Link to="/pos/new" className="button">+ New purchase order</Link>
          </div>
          {error && <p className="error" role="alert">{error}</p>}
          {!pos && !error && <p className="muted">Loading…</p>}
          {pos && pos.length === 0 && (
            <div className="card empty">
              <p>You haven't created any purchase orders yet.</p>
              <Link to="/pos/new" className="button">Create your first PO</Link>
            </div>
          )}
          {pos && pos.length > 0 && (
            <table className="table">
              <thead>
                <tr><th>PO number</th><th>PO date</th><th>Vendor</th><th className="num">Total</th><th>Lines</th><th>Status</th></tr>
              </thead>
              <tbody>
                {pos.map((p) => (
                  <tr key={p.id} className="clickable" onClick={() => navigate(`/pos/${p.id}`)}>
                    <td><Link to={`/pos/${p.id}`}>{p.po_number}</Link></td>
                    <td>{formatDate(p.po_date) || <span className="muted">—</span>}</td>
                    <td>{p.vendor_name || <span className="muted">—</span>}</td>
                    <td className="num">{p.total_paise !== null ? formatINR(p.total_paise) : <span className="muted">—</span>}</td>
                    <td>{p.line_count}</td>
                    <td><StatusBadge status={p.status} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
      ) : (
        <div className="card">
          <h1>Welcome, {user.fullName || user.username}</h1>
          <p className="muted">Purchase orders waiting for your decision will appear here.</p>
        </div>
      )}
    </Layout>
  )
}
