import { useState } from 'react'
import type { FormEvent } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { supabase } from '../lib/supabaseClient'
import { EmailCodeForm } from '../components/EmailCodeForm'
import { AppleSignInButton } from '../components/AppleSignInButton'
import { isNewAccount, needsDietQuestions } from '../lib/appleSignInFlow'
import { track } from '../lib/events'

export function LoginPage() {
  const nav = useNavigate()
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // Email code is the default. The password form stays as a fallback for now.
  const [usePassword, setUsePassword] = useState(false)

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setError(null)
    const { error } = await supabase.auth.signInWithPassword({ email, password })
    setBusy(false)
    if (error) return setError(error.message)
    nav('/', { replace: true })
  }

  return (
    <div className="auth-wrap">
      <div className="auth-card stack">
        <div className="auth-hero">
          <div className="auth-logo">ShareChef</div>
          <div className="spacer" />
          <div className="auth-title">Welcome back</div>
          <div className="auth-sub">Sign in to cook with Micheli.</div>
        </div>

        <AppleSignInButton
          onSignedIn={(session) => {
            // Someone new can start here too: ask about allergies before cooking.
            const isNew = isNewAccount(session.user)
            if (isNew) track('account_created', undefined, session.access_token)
            nav(needsDietQuestions(isNew, null) ? '/preferences' : '/', { replace: true })
          }}
        />
        {!usePassword && (
          <EmailCodeForm mode="signin" onSignedIn={() => nav('/', { replace: true })} />
        )}
        <div className="auth-alt" style={{ marginTop: 0 }}>
          <button type="button" className="link-btn" onClick={() => { setUsePassword((v) => !v); setError(null) }}>
            {usePassword ? 'Sign in with an email code instead' : 'Sign in with a password instead'}
          </button>
        </div>

        {usePassword && (
        <form className="card stack" onSubmit={onSubmit}>
          <div className="field">
            <label className="label">Email</label>
            <input
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="you@example.com"
              autoComplete="email"
              required
            />
          </div>
          <div className="field">
            <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
              <label className="label">Password</label>
              <button
                type="button"
                className="btn btn-ghost"
                style={{ padding: '2px 8px', fontSize: 13 }}
                onClick={() => setShowPassword((v) => !v)}
                aria-label={showPassword ? 'Hide password' : 'Show password'}
              >
                {showPassword ? '🙈 Hide' : '👁 Show'}
              </button>
            </div>
            <input
              type={showPassword ? 'text' : 'password'}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="Your password"
              autoComplete="current-password"
              required
            />
          </div>
          <div style={{ textAlign: 'right', marginTop: -4 }}>
            <Link to="/reset" className="auth-alt" style={{ margin: 0, fontSize: 13 }}>
              Forgot password?
            </Link>
          </div>
          {error && <div className="alert alert-error">{error}</div>}
          <button className="btn btn-primary btn-block" disabled={busy}>
            {busy ? 'Signing in…' : 'Sign in'}
          </button>
        </form>
        )}

        <div className="auth-alt">
          New to ShareChef? <Link to="/signup">Create an account</Link>
        </div>

        <a
          className="app-store-badge"
          href="https://apps.apple.com/us/app/sharechef-ai/id6787142176"
          target="_blank"
          rel="noopener noreferrer"
          aria-label="Download ShareChef AI on the App Store"
        >
          <img src="/app-store-badge.svg" alt="Download on the App Store" width="140" height="47" />
        </a>

        <div
          className="muted"
          style={{ display: 'flex', gap: 18, justifyContent: 'center', fontSize: 13, marginTop: 14 }}
        >
          <Link to="/about">About</Link>
          <Link to="/faq">FAQ</Link>
          <Link to="/pricing">Pricing</Link>
        </div>
      </div>
    </div>
  )
}
