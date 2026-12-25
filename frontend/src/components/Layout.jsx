import { useState } from 'react'
import { Link } from 'react-router'
import { useAuth } from '../auth/AuthContext.jsx'

export function Layout({ children }) {
  const { user, logout } = useAuth()
  const [loggingOut, setLoggingOut] = useState(false)
  const roles = [user.isCreator && 'Creator', user.isApprover && 'Approver'].filter(Boolean)

  return (
    <>
      <header className="topbar">
        <Link to="/" className="brand">PO Approvals</Link>
        <div className="topbar-right">
          <span>
            {user.fullName || user.username}{' '}
            <span className="muted">({user.username})</span>{' '}
            {roles.map((r) => <span key={r} className="badge">{r}</span>)}
          </span>
          <button className="secondary" disabled={loggingOut}
            onClick={() => { setLoggingOut(true); logout() }}>
            {loggingOut ? 'Logging out…' : 'Log out'}
          </button>
        </div>
      </header>
      <main className="page">{children}</main>
    </>
  )
}

export function StatusBadge({ status }) {
  return <span className={`status status-${status.toLowerCase()}`}>{status}</span>
}
