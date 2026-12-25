import { useEffect, useState } from 'react'
import type { Session } from '@supabase/supabase-js'
import { supabase } from '../lib/supabaseClient'
import { guardInstallChannel } from '../lib/installGuard'
import { makeEnsureProfile, type PendingProfile } from '../lib/ensureProfile'

const GUEST_KEY = 'sharechef_guest'
const PENDING_PROFILE_KEY = 'sharechef_pending_profile'

export type { PendingProfile }

/** Called from Signup.tsx to hold the chosen dietary answers until a real session exists. */
export function stashPendingProfile(data: PendingProfile): void {
  try {
    localStorage.setItem(PENDING_PROFILE_KEY, JSON.stringify(data))
  } catch {
    /* ignore storage errors */
  }
}

/** Creates a profiles row for this user once, using any stashed signup answers
 *  (or defaults if none are found, e.g. confirmed on another device). Every
 *  sign-in event calls this; calls for the same user share one attempt. */
const ensureProfile = makeEnsureProfile({
  async exists(userId) {
    const { data, error } = await supabase.from('profiles').select('id').eq('id', userId).maybeSingle()
    if (error) throw error
    return !!data
  },
  async insert(row) {
    const { error } = await supabase.from('profiles').insert(row)
    if (!error) return 'inserted'
    if (error.code === '23505') return 'duplicate'
    throw error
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
})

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

  useEffect(() => {
    let alive = true

    // A new install over another build (TestFlight <-> App Store) keeps the old
    // login; drop it before reading the session so the app starts at sign-up.
    guardInstallChannel().then(() => supabase.auth.getSession()).then(({ data }) => {
      if (!alive) return
      setSession(data.session ?? null)
      setLoading(false)
      if (data.session?.user?.id) ensureProfile(data.session.user.id)
    })

    const { data: sub } = supabase.auth.onAuthStateChange((_event, s) => {
      setSession(s)
      setLoading(false)
      if (s?.user?.id) ensureProfile(s.user.id)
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
  }
}
