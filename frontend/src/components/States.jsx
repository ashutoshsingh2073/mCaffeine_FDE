// Shared loading / empty / error states so every screen behaves the same.

export function Loading({ label = 'Loading…' }) {
  return <p className="state muted" role="status">{label}</p>
}

export function ErrorState({ message, onRetry }) {
  return (
    <div className="state error-box" role="alert">
      <p>{message || 'Something went wrong. Please try again.'}</p>
      {onRetry && <button type="button" className="secondary" onClick={onRetry}>Try again</button>}
    </div>
  )
}

export function Empty({ children }) {
  return <div className="card empty">{children}</div>
}
