// Web → iPhone Plus route tests. Run: node tests/web-upgrade.test.mjs
//
// The web paywall cannot sell Plus (Apple in-app only), so it must send the
// user to the right App Store page, show the right price, and only offer the
// "open the app" link on iPhone/iPad, and that link must open a screen the
// app's deep-link router actually accepts.
import { execSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const OUT = new URL('./.compiled-webupgrade/', import.meta.url).pathname
mkdirSync(OUT, { recursive: true })
execSync(
  `npx tsc src/lib/webUpgrade.ts src/lib/deepLink.ts ` +
  `--outDir ${OUT} --module esnext --target es2020 --moduleResolution bundler --strict --skipLibCheck`,
  { stdio: 'inherit' }
)
const w = await import(pathToFileURL(OUT + 'webUpgrade.js').href)
const { parseDeepLink } = await import(pathToFileURL(OUT + 'deepLink.js').href)

const results = []
function check(name, cond, detail = '') {
  results.push(!!cond)
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`)
}

check('price is $9.99', w.PLUS_WEB_PRICE === '$9.99')
check('App Store link is the ShareChef AI listing', w.APP_STORE_URL === 'https://apps.apple.com/us/app/sharechef-ai/id6787142176')
check('open-app link lands on the in-app Plus screen', parseDeepLink(w.OPEN_APP_PLUS_URL) === '/pricing')
const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1'
const ipad = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15'
const android = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36'
check('iPhone browser gets the open-app link', w.isAppleMobileBrowser(iphone))
check('iPad (desktop-mode UA with touch) gets the open-app link', w.isAppleMobileBrowser(ipad, 5))
check('Mac desktop does not', !w.isAppleMobileBrowser(ipad, 0))
check('Android does not', !w.isAppleMobileBrowser(android))

const failed = results.filter((r) => !r).length
console.log(`\n${results.length - failed}/${results.length} passed`)
process.exit(failed ? 1 : 0)
