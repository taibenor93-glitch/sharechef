import type { ReactNode } from 'react'
import { Navigate } from 'react-router-dom'
import { useAuth } from '../hooks/useAuth'
import { screenFor } from '../lib/profileGate'
import { ProfileSetup } from './ProfileSetup'

export function ProtectedRoute({ children }: { children: ReactNode }) {
  const { authed, loading, profileStatus, retryProfile } = useAuth()
  if (loading) return null
  const screen = screenFor(authed, profileStatus)
  if (screen === 'signin') return <Navigate to="/signup" replace />
  // Signed in but no confirmed profile yet: no fridge until the server says ok.
  if (screen === 'setup') {
    return (
      <div className="auth-wrap">
        <div className="auth-card stack">
          <ProfileSetup status={profileStatus} onRetry={() => void retryProfile()} />
        </div>
      </div>
    )
  }
  return <>{children}</>
}
