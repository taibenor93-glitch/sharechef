import type { ProfileStatus } from '../lib/profileGate'

// Shown after sign-in while the server makes sure the profile exists, and with
// Retry if that failed. The user stays signed in either way.
export function ProfileSetup({ status, onRetry }: { status: ProfileStatus; onRetry: () => void }) {
  if (status === 'failed') {
    return (
      <div className="card stack">
        <div className="alert alert-error">
          We couldn't finish setting up your kitchen. Check your connection, then tap Retry.
        </div>
        <button type="button" className="btn btn-primary btn-block" onClick={onRetry}>
          Retry
        </button>
      </div>
    )
  }
  return (
    <div className="card stack" style={{ alignItems: 'center' }}>
      <div className="spinner" />
      <div className="muted">Setting up your kitchen…</div>
    </div>
  )
}
