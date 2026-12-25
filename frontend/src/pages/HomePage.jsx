import { useState } from 'react'
import { useAuth } from '../auth/AuthContext.jsx'

export function HomePage() {
  const { user, logout } = useAuth()
  const [loggingOut, setLoggingOut] = useState(false)

  const roles = [user.isCreator && 'Creator', user.isApprover && 'Approver'].filter(Boolean)

  return (
    <>
      <header className="topbar">
        <strong>PO Approvals</strong>
        <div className="topbar-right">
          <span className="muted">{user.username}</span>
          <button className="secondary" disabled={loggingOut}
            onClick={() => { setLoggingOut(true); logout() }}>
            {loggingOut ? 'Logging out…' : 'Log out'}
          </button>
        </div>
      </header>

      <main className="page">
        <div className="card">
          <h1>Welcome, {user.fullName || user.username}</h1>
          <p>Username: <strong>{user.username}</strong></p>
          <p>
            Roles:{' '}
            {roles.map((r) => <span key={r} className="badge">{r}</span>)}
          </p>
        </div>
      </main>
    </>
  )
}
