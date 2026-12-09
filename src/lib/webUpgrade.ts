// Web → iPhone Plus route.
//
// Plus is sold only as an Apple in-app subscription, so a web user who hits the
// free limit cannot pay on the web. The web paywall sends them to the iPhone
// app instead. Plus is tied to the ShareChef account (RevenueCat appUserID =
// Supabase user id, server stores profiles.plan), so once they buy in the app
// with the same sign-in, the web unlocks too.

/** Shown on the web, where the App Store price cannot be looked up. */
export const PLUS_WEB_PRICE = '$9.99'

/** ShareChef AI on the US App Store. */
export const APP_STORE_URL = 'https://apps.apple.com/us/app/sharechef-ai/id6787142176'

/** Opens the installed iPhone app on its Plus screen (see src/lib/deepLink.ts). */
export const OPEN_APP_PLUS_URL = 'sharechef://open/pricing'

/** True for iPhone/iPad browsers, where the "open the app" link can work. */
export function isAppleMobileBrowser(userAgent: string, maxTouchPoints = 0): boolean {
  if (/iPhone|iPad|iPod/i.test(userAgent)) return true
  // iPadOS 13+ reports itself as a Mac; touch support gives it away.
  return /Macintosh/i.test(userAgent) && maxTouchPoints > 1
}
