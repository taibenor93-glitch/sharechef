// iPhone wiring for src/lib/appleSignInFlow.ts.
// iPhone side: ios/App/App/AppleSignInPlugin.swift
import { Capacitor, registerPlugin } from '@capacitor/core'
import type { Session } from '@supabase/supabase-js'
import { supabase } from './supabaseClient'
import { runAppleSignIn, type AppleSignInResult } from './appleSignInFlow'

interface AppleSignInPlugin {
  authorize(options: { nonce: string }): Promise<{ identityToken?: string }>
}

const AppleSignInNative = registerPlugin<AppleSignInPlugin>('AppleSignIn')

/** iPhone and iPad app only. The website keeps email codes. */
export function appleSignInAvailable(): boolean {
  return Capacitor.getPlatform() === 'ios' && Capacitor.isPluginAvailable('AppleSignIn')
}

export function signInWithApple(): Promise<AppleSignInResult<Session>> {
  return runAppleSignIn<Session>({
    authorize: (nonce) => AppleSignInNative.authorize({ nonce }),
    exchange: async (token, nonce) => {
      const { data, error } = await supabase.auth.signInWithIdToken({ provider: 'apple', token, nonce })
      return { session: data.session, error }
    },
  })
}
