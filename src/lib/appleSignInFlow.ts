// Sign in with Apple, the part with no iPhone or network code in it, so
// tests/apple-sign-in.test.mjs can run it. Wiring: src/lib/appleSignIn.ts.

export interface AppleSignInDeps<S> {
  /** Shows Apple's sheet. Gets the HASHED nonce. Rejects with code 'CANCELED' when closed. */
  authorize: (hashedNonce: string) => Promise<{ identityToken?: string }>
  /** Trades Apple's token for a Supabase session. Gets the RAW nonce. */
  exchange: (identityToken: string, rawNonce: string) => Promise<{ session: S | null; error: unknown }>
}

export type AppleSignInResult<S> =
  | { status: 'ok'; session: S }
  | { status: 'canceled' }
  | { status: 'error'; message: string }

const FAILED = 'Apple sign in did not work. Please try again, or use an email code below.'

export function randomNonce(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
}

/** Never throws. Anything but 'ok' leaves the user on the same screen. */
export async function runAppleSignIn<S>(deps: AppleSignInDeps<S>): Promise<AppleSignInResult<S>> {
  try {
    const raw = randomNonce()
    const { identityToken } = await deps.authorize(await sha256Hex(raw))
    if (!identityToken) return { status: 'error', message: FAILED }
    const { session, error } = await deps.exchange(identityToken, raw)
    if (error || !session) return { status: 'error', message: FAILED }
    return { status: 'ok', session }
  } catch (e) {
    if ((e as { code?: string } | null)?.code === 'CANCELED') return { status: 'canceled' }
    return { status: 'error', message: FAILED }
  }
}

/** True when this sign-in is the one that created the account. */
export function isNewAccount(user: { created_at?: string; last_sign_in_at?: string }): boolean {
  const created = Date.parse(user.created_at ?? '')
  const signedIn = Date.parse(user.last_sign_in_at ?? '')
  return Number.isFinite(created) && Number.isFinite(signedIn) && Math.abs(signedIn - created) < 10_000
}

interface DietAnswers {
  glutenFree: boolean
  dairyFree: boolean
  kosher: boolean
  celiac: boolean
  allergies: string[]
}

/** Apple skips the sign-up form, so a new account with no diet or allergy
 *  answers goes to Preferences first instead of straight to cooking. */
export function needsDietQuestions(isNew: boolean, answers: DietAnswers | null): boolean {
  if (!isNew) return false
  if (!answers) return true
  return !(answers.glutenFree || answers.dairyFree || answers.kosher || answers.celiac || answers.allergies.length)
}
