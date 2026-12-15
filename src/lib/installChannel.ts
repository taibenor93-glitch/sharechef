// Where this iPhone build came from: a TestFlight build or the App Store.
//
// Why it matters: installing the App Store version over a TestFlight build
// (or the other way round) keeps the app's saved data, including the login.
// Dec 15 2026: Tai installed ShareChef from the App Store over the TestFlight
// build and landed straight on the cook screen, signed in to the old account,
// instead of on sign-up. A change of source is now treated as a new install:
// the saved login is dropped once and the app starts at sign-up.
//
// Pure logic with injected dependencies so it can be tested without Capacitor.
// The wiring lives in src/lib/installGuard.ts.

export type InstallChannel = 'testflight' | 'appstore'

export const INSTALL_CHANNEL_KEY = 'sc.installChannel'

export interface InstallChannelDeps {
  /** The channel of the running build, or null when it can't be told (older build, web). */
  current(): Promise<InstallChannel | null>
  readStored(): Promise<string | null>
  writeStored(channel: InstallChannel): Promise<void>
  /** Drops the saved login on this device only. */
  signOut(): Promise<void>
}

export type InstallCheckResult = 'signed-out' | 'kept' | 'unknown'

/**
 * Runs once per app launch, before the saved login is read.
 * - First launch with this check (no channel saved yet): remember the channel,
 *   keep the login. Existing App Store users are not signed out by the update.
 * - Same channel as last time: keep the login.
 * - Different channel: this is a new install over another build; sign out.
 * Never throws: a failure here must never block the app from opening.
 */
export async function checkInstallChannel(deps: InstallChannelDeps): Promise<InstallCheckResult> {
  let current: InstallChannel | null = null
  try {
    current = await deps.current()
  } catch {
    return 'unknown'
  }
  if (current !== 'testflight' && current !== 'appstore') return 'unknown'

  let stored: string | null = null
  try {
    stored = await deps.readStored()
  } catch {
    stored = null
  }

  let result: InstallCheckResult = 'kept'
  if (stored && stored !== current) {
    try {
      await deps.signOut()
      result = 'signed-out'
    } catch {
      // Don't save the new channel: try again on the next launch.
      return 'unknown'
    }
  }
  if (stored !== current) {
    try { await deps.writeStored(current) } catch { /* try again next launch */ }
  }
  return result
}
