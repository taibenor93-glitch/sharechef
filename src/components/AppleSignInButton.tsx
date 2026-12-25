import { useState } from 'react'
import type { Session } from '@supabase/supabase-js'
import { appleSignInAvailable, signInWithApple } from '../lib/appleSignIn'

type Props = {
  /** Runs right before Apple's sheet opens (e.g. stash signup answers). */
  onBeforeSignIn?: () => void
  onSignedIn: (session: Session) => void
}

export function AppleSignInButton({ onBeforeSignIn, onSignedIn }: Props) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  if (!appleSignInAvailable()) return null

  const onClick = async () => {
    setBusy(true)
    setError(null)
    onBeforeSignIn?.()
    const result = await signInWithApple()
    setBusy(false)
    if (result.status === 'error') setError(result.message)
    if (result.status === 'ok') onSignedIn(result.session)
  }

  return (
    <div className="stack" style={{ gap: 10 }}>
      <button type="button" className="btn btn-apple btn-block" disabled={busy} onClick={() => void onClick()}>
        <svg viewBox="0 0 384 512" width="16" height="20" aria-hidden="true" fill="currentColor">
          <path d="M318.7 268.7c-.2-36.7 16.4-64.4 50-84.8-18.8-26.9-47.2-41.7-84.7-44.6-35.5-2.8-74.3 20.7-88.5 20.7-15 0-49.4-19.7-76.4-19.7C63.3 141.2 4 184.8 4 273.5q0 39.3 14.4 81.2c12.8 36.7 59 126.7 107.2 125.2 25.2-.6 43-17.9 75.8-17.9 31.8 0 48.3 17.9 76.4 17.9 48.6-.7 90.4-82.5 102.6-119.3-65.2-30.7-61.7-90-61.7-91.9zm-56.6-164.2c27.3-32.4 24.8-61.9 24-72.5-24.1 1.4-52 16.4-67.9 34.9-17.5 19.8-27.8 44.3-25.6 71.9 26.1 2 49.9-11.4 69.5-34.3z" />
        </svg>
        {busy ? 'Opening Apple…' : 'Continue with Apple'}
      </button>
      {error && <div className="alert alert-error">{error}</div>}
      <div className="muted" style={{ fontSize: 13, textAlign: 'center' }}>or use an email code</div>
    </div>
  )
}
