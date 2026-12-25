// Sign in with Apple tests. Run: node tests/apple-sign-in.test.mjs
// Compiles the real source; no React, no Capacitor, no simulator, no network.
import { execSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const results = []
function ok(name, pass) { results.push(!!pass); console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}`) }
const read = (p) => (existsSync(p) ? readFileSync(p, 'utf8') : '')

const OUT = new URL('./.compiled-applesignin/', import.meta.url).pathname
mkdirSync(OUT, { recursive: true })
execSync(
  `npx tsc src/lib/appleSignInFlow.ts --outDir ${OUT} --module esnext --target es2020 ` +
  `--lib es2020,dom --moduleResolution bundler --strict --skipLibCheck`, { stdio: 'inherit' })
const { runAppleSignIn, isNewAccount, needsDietQuestions, sha256Hex, randomNonce } =
  await import(pathToFileURL(`${OUT}appleSignInFlow.js`).href)

const hex = (s) => createHash('sha256').update(s).digest('hex')
const session = { access_token: 't', user: { id: 'u1' } }

ok('sha256Hex matches a known implementation', (await sha256Hex('abc')) === hex('abc'))
const a = randomNonce(), b = randomNonce()
ok('nonce is long and different each time', a.length >= 32 && a !== b)

{
  let sent, got
  const r = await runAppleSignIn({
    authorize: async (n) => { sent = n; return { identityToken: 'apple-token' } },
    exchange: async (token, raw) => { got = { token, raw }; return { session, error: null } },
  })
  ok('success returns the session', r.status === 'ok' && r.session === session)
  ok('Apple token goes to Supabase', got.token === 'apple-token')
  ok('Apple gets the hash, Supabase gets the raw nonce', sent === hex(got.raw) && sent !== got.raw)
}
{
  let calls = 0
  const r = await runAppleSignIn({
    authorize: async () => { throw Object.assign(new Error('x'), { code: 'CANCELED' }) },
    exchange: async () => { calls++; return { session, error: null } },
  })
  ok('closing the Apple sheet is not an error', r.status === 'canceled' && calls === 0)
}
for (const [name, deps] of [
  ['Apple failure', { authorize: async () => { throw new Error('boom') }, exchange: async () => ({ session, error: null }) }],
  ['missing token', { authorize: async () => ({}), exchange: async () => ({ session, error: null }) }],
  ['Supabase refusal', { authorize: async () => ({ identityToken: 't' }), exchange: async () => ({ session: null, error: new Error('no') }) }],
  ['network failure', { authorize: async () => ({ identityToken: 't' }), exchange: async () => { throw new Error('offline') } }],
  ['no session back', { authorize: async () => ({ identityToken: 't' }), exchange: async () => ({ session: null, error: null }) }],
]) {
  const r = await runAppleSignIn(deps)
  ok(`${name}: stays out, points to the email code`, r.status === 'error' && /email code/i.test(r.message))
}

ok('account made seconds ago is new', isNewAccount({ created_at: '2026-12-25T16:00:00Z', last_sign_in_at: '2026-12-25T16:00:01Z' }))
ok('older account is not new', !isNewAccount({ created_at: '2026-12-01T16:00:00Z', last_sign_in_at: '2026-12-25T16:00:01Z' }))
ok('missing dates are not treated as new', !isNewAccount({}))
const none = { glutenFree: false, dairyFree: false, kosher: false, celiac: false, allergies: [] }
ok('new account with no answers is asked about diet', needsDietQuestions(true, none) && needsDietQuestions(true, null))
ok('answers already given are not asked again', !needsDietQuestions(true, { ...none, celiac: true }) && !needsDietQuestions(true, { ...none, allergies: ['peanuts'] }))
ok('returning user is never sent to diet questions', !needsDietQuestions(false, none))

const btn = read('src/components/AppleSignInButton.tsx')
ok('button only shows on iPhone with the native plugin', /getPlatform\(\) === 'ios'/.test(read('src/lib/appleSignIn.ts')) && /isPluginAvailable\('AppleSignIn'\)/.test(read('src/lib/appleSignIn.ts')) && /appleSignInAvailable\(\)/.test(btn))
for (const p of ['Login', 'Signup']) {
  const src = read(`src/pages/${p}.tsx`)
  ok(`${p} has Apple and still has the email code`, /<AppleSignInButton/.test(src) && /<EmailCodeForm/.test(src))
}
const proj = read('ios/App/App.xcodeproj/project.pbxproj')
ok('Xcode project compiles the plugin', (proj.match(/AppleSignInPlugin\.swift/g) || []).length === 6)
ok('plugin is registered', /registerPluginInstance\(AppleSignInPlugin\(\)\)/.test(read('ios/App/App/MainViewController.swift')))
ok('app has the Apple sign in entitlement', /com\.apple\.developer\.applesignin/.test(read('ios/App/App/App.entitlements')))

const failed = results.filter((x) => !x).length
console.log(`\n${results.length - failed}/${results.length} passed`)
process.exit(failed ? 1 : 0)
