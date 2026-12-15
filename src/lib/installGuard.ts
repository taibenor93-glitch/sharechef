// Wiring for src/lib/installChannel.ts on iPhone/iPad.
// iPhone side: installChannel() in ios/App/App/AppReviewPlugin.swift.
import { Capacitor, registerPlugin } from '@capacitor/core'
import { Preferences } from '@capacitor/preferences'
import { supabase } from './supabaseClient'
import { checkInstallChannel, INSTALL_CHANNEL_KEY, type InstallChannel } from './installChannel'

interface InstallInfoPlugin {
  installChannel(): Promise<{ channel: string }>
}

const AppStoreInfo = registerPlugin<InstallInfoPlugin>('AppReview')

let once: Promise<unknown> | null = null

/** Call before reading the saved login. Runs once per launch; web is a no-op. */
export function guardInstallChannel(): Promise<unknown> {
  if (!Capacitor.isNativePlatform()) return Promise.resolve('unknown')
  if (!once) {
    once = checkInstallChannel({
      current: async () => {
        const { channel } = await AppStoreInfo.installChannel()
        return channel === 'testflight' || channel === 'appstore' ? (channel as InstallChannel) : null
      },
      readStored: async () => (await Preferences.get({ key: INSTALL_CHANNEL_KEY })).value,
      writeStored: async (channel) => { await Preferences.set({ key: INSTALL_CHANNEL_KEY, value: channel }) },
      signOut: async () => {
        const { error } = await supabase.auth.signOut({ scope: 'local' })
        if (error) throw error
      },
    })
  }
  return once
}
