import { Navigate, useLocation } from 'react-router'
import { useAuth } from './AuthContext.jsx'

// Convenience only: keeps logged-out users on the login page.
// The real protection is on the server (every API route checks the cookie).
export function RequireAuth({ children }) {
  const { user, loading } = useAuth()
  const location = useLocation()

  if (loading) return <p className="center muted">Loading…</p>
  if (!user) return <Navigate to="/login" replace state={{ from: location.pathname }} />
  return children
}
