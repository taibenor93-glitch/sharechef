// The app does not show the fridge until the server confirms this user has a
// profiles row (POST /api/profile/ensure). Dec 25 2026: 6 of 13 new users had
// signed in but had no row, because the app's own insert never committed.
//
// Pure logic with injected I/O, so tests run without React or Supabase.

export interface PendingProfile {
  glutenFree: boolean
  dairyFree: boolean
  kosher: boolean
  celiac: boolean
  allergies: string[]
}

export type ProfileStatus = 'none' | 'checking' | 'ready' | 'failed'

export interface GateDeps {
  /** Asks the server to make sure the row exists. true only on { ok: true }. */
  call(token: string, diet: Partial<PendingProfile>): Promise<boolean>
  readPending(): Partial<PendingProfile>
  clearPending(): void
  /** Remembers, across launches, that this user's row was confirmed. */
  readReady(userId: string): boolean
  writeReady(userId: string): void
}

export function makeProfileGate(deps: GateDeps) {
  const ready = new Set<string>()
  const inFlight = new Map<string, Promise<boolean>>()

  function isReady(userId: string): boolean {
    if (ready.has(userId)) return true
    try {
      if (deps.readReady(userId)) { ready.add(userId); return true }
    } catch { /* storage unavailable: ask the server */ }
    return false
  }

  /** Calls for the same user share one request. Failures are not remembered. */
  function ensure(userId: string, token: string): Promise<boolean> {
    if (!userId || !token) return Promise.resolve(false)
    if (isReady(userId)) return Promise.resolve(true)
    const running = inFlight.get(userId)
    if (running) return running
    const p = (async () => {
      let ok = false
      try { ok = await deps.call(token, deps.readPending()) } catch { ok = false }
      if (ok) {
        ready.add(userId)
        try { deps.writeReady(userId) } catch { /* ignore */ }
        // Signup answers are kept until the server has them.
        try { deps.clearPending() } catch { /* ignore */ }
      }
      return ok
    })().finally(() => { inFlight.delete(userId) })
    inFlight.set(userId, p)
    return p
  }

  return { isReady, ensure }
}

/** After the email code is accepted: move forward only once the profile is ok. */
export async function finishCodeSignIn(
  ensure: () => Promise<boolean>,
  onSignedIn: () => void,
): Promise<'signed-in' | 'retry'> {
  let ok = false
  try { ok = await ensure() } catch { ok = false }
  if (!ok) return 'retry'
  onSignedIn()
  return 'signed-in'
}

/** Which screen a signed-in route shows. Never the fridge before 'ready'. */
export function screenFor(hasSession: boolean, status: ProfileStatus): 'signin' | 'setup' | 'app' {
  if (!hasSession) return 'signin'
  return status === 'ready' ? 'app' : 'setup'
}
