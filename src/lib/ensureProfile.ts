// Creates a user's profiles row once. Every sign-in event (initial session,
// SIGNED_IN, token refresh) used to start its own select + insert, so up to 7
// inserts raced and 6 failed with 409 (Dec 25 2026). Now calls for the same
// user share one attempt. A failed attempt is not remembered, so the next
// sign-in event tries again. It only ever inserts: an existing row (and its
// diet and allergy settings) is never touched.
//
// Pure logic with injected storage, so tests run without Supabase or React.

export interface PendingProfile {
  glutenFree: boolean
  dairyFree: boolean
  kosher: boolean
  celiac: boolean
  allergies: string[]
}

export interface ProfileRow {
  id: string
  gluten_free: boolean
  dairy_free: boolean
  kosher: boolean
  celiac: boolean
  allergies: string[]
}

export interface ProfileDeps {
  /** true if a row exists, false if not; throws on a read error. */
  exists(userId: string): Promise<boolean>
  /** Inserts the row; throws on error. A duplicate-key error counts as done. */
  insert(row: ProfileRow): Promise<'inserted' | 'duplicate'>
  readPending(): Partial<PendingProfile>
  clearPending(): void
}

export function makeEnsureProfile(deps: ProfileDeps): (userId: string) => Promise<void> {
  const done = new Set<string>()
  const inFlight = new Map<string, Promise<void>>()

  async function attempt(userId: string): Promise<void> {
    if (await deps.exists(userId)) return
    const pending = deps.readPending()
    await deps.insert({
      id: userId,
      gluten_free: pending.glutenFree ?? false,
      dairy_free: pending.dairyFree ?? false,
      kosher: pending.kosher ?? false,
      celiac: pending.celiac ?? false,
      allergies: pending.allergies ?? [],
    })
    // Clear the signup answers only once they are saved.
    deps.clearPending()
  }

  return function ensureProfile(userId: string): Promise<void> {
    if (!userId || done.has(userId)) return Promise.resolve()
    const running = inFlight.get(userId)
    if (running) return running
    const p = attempt(userId)
      .then(() => { done.add(userId) })
      .catch(() => { /* not remembered: the next sign-in event retries */ })
      .finally(() => { inFlight.delete(userId) })
    inFlight.set(userId, p)
    return p
  }
}
