import { useEffect, useState } from 'react'
import type { Session } from '@supabase/supabase-js'
import { supabase } from '../lib/supabaseClient'
import { guardInstallChannel } from '../lib/installGuard'
import { API_BASE } from '../lib/apiBase'
import { makeProfileGate, type PendingProfile, type ProfileStatus } from '../lib/profileGate'

const GUEST_KEY = 'sharechef_guest'
const PENDING_PROFILE_KEY = 'sharechef_pending_profile'

export type { PendingProfile, ProfileStatus }

/** Called from Signup.tsx to hold the chosen dietary answers until a real session exists. */
export function stashPendingProfile(data: PendingProfile): void {
  try {
    localStorage.setItem(PENDING_PROFILE_KEY, JSON.stringify(data))
  } catch {
    /* ignore storage errors */
  }
}

// The server creates the profiles row (never overwriting one), with any
// stashed signup answers. The fridge waits for it. See src/lib/profileGate.ts.
const READY_PREFIX = 'sc.profileReady.'
const gate = makeProfileGate({
  async call(token, diet) {
    try {
      const res = await fetch(`${API_BASE}/api/profile/ensure`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ diet }),
      })
      if (!res.ok) return false
      const json = await res.json().catch(() => null)
      return json?.ok === true
    } catch {
      return false
    }
  },
  readPending() {
    try {
      const raw = localStorage.getItem(PENDING_PROFILE_KEY)
      return raw ? JSON.parse(raw) : {}
    } catch {
      return {}
    }
  },
  clearPending() {
    try {
      localStorage.removeItem(PENDING_PROFILE_KEY)
    } catch {
      /* ignore storage errors */
    }
  },
  readReady: (userId) => localStorage.getItem(READY_PREFIX + userId) === '1',
  writeReady: (userId) => localStorage.setItem(READY_PREFIX + userId, '1'),
})

// One shared status for whichever user is signed in, so the code form and the
// route guards see the same answer from the same single request.
let profileState: { userId: string | null; status: ProfileStatus } = { userId: null, status: 'none' }
const profileListeners = new Set<() => void>()
function setProfileState(next: typeof profileState): void {
  profileState = next
  profileListeners.forEach((fn) => fn())
}

function profileStatusFor(session: Session | null): ProfileStatus {
  if (!session) return 'none'
  if (gate.isReady(session.user.id)) return 'ready'
  return profileState.userId === session.user.id ? profileState.status : 'checking'
}

/** Makes sure the signed-in user has a profile. Resolves true once it does. */
export async function ensureProfileFor(session: Session | null): Promise<boolean> {
  const userId = session?.user?.id
  const token = session?.access_token
  if (!userId || !token) return false
  if (gate.isReady(userId)) {
    if (profileState.userId !== userId || profileState.status !== 'ready') setProfileState({ userId, status: 'ready' })
    return true
  }
  if (profileState.userId !== userId || profileState.status !== 'checking') setProfileState({ userId, status: 'checking' })
  const ok = await gate.ensure(userId, token)
  if (profileState.userId === userId) setProfileState({ userId, status: ok ? 'ready' : 'failed' })
  return ok
}

/** Turn guest mode on/off and notify all useAuth listeners. */
export function setGuest(on: boolean): void {
  try {
    if (on) localStorage.setItem(GUEST_KEY, '1')
    else localStorage.removeItem(GUEST_KEY)
  } catch {
    /* ignore storage errors */
  }
  window.dispatchEvent(new Event('sc-auth'))
}

function readGuest(): boolean {
  try {
    return localStorage.getItem(GUEST_KEY) === '1'
  } catch {
    return false
  }
}

export function useAuth() {
  const [session, setSession] = useState<Session | null>(null)
  const [guest, setGuestState] = useState<boolean>(readGuest)
  const [loading, setLoading] = useState(true)
  const [, setProfileTick] = useState(0)

  useEffect(() => {
    const onChange = () => setProfileTick((n) => n + 1)
    profileListeners.add(onChange)
    return () => { profileListeners.delete(onChange) }
  }, [])

  useEffect(() => {
    let alive = true

    // A new install over another build (TestFlight <-> App Store) keeps the old
    // login; drop it before reading the session so the app starts at sign-up.
    guardInstallChannel().then(() => supabase.auth.getSession()).then(({ data }) => {
      if (!alive) return
      setSession(data.session ?? null)
      setLoading(false)
      // Launch with a saved login: make sure the profile exists.
      if (data.session) void ensureProfileFor(data.session)
    })

    const { data: sub } = supabase.auth.onAuthStateChange((_event, s) => {
      setSession(s)
      setLoading(false)
      if (s) void ensureProfileFor(s)
    })

    const onGuest = () => setGuestState(readGuest())
    window.addEventListener('sc-auth', onGuest)
    window.addEventListener('storage', onGuest)

    return () => {
      alive = false
      sub.subscription.unsubscribe()
      window.removeEventListener('sc-auth', onGuest)
      window.removeEventListener('storage', onGuest)
    }
  }, [])

  return {
    session,
    guest,
    loading,
    // Sign-in is required: guest mode no longer opens the app.
    authed: !!session,
    userId: session?.user.id ?? null,
    // 'checking' until the shared status is about this session's user.
    profileStatus: profileStatusFor(session),
    retryProfile: () => ensureProfileFor(session),
  }
}
