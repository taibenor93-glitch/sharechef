// Profile-on-auth tests. Run: node tests/profile-on-auth.test.mjs
//
// Dec 25 2026: in 14 days, 13 real signups and 1 cook. 6 people had an auth
// user but no profiles row: the app's own profile insert never committed, and
// nothing ever tried again. The server now creates the row on any signed-in
// request, and the app does not show the fridge until that has succeeded.
//
// Part A runs the real Express app and voice proxy in-process against a fake
// Supabase (no network). Part B compiles the real client logic.
import { execSync } from 'node:child_process'
import { mkdirSync, readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { WebSocket } from 'ws'

const results = []
function check(name, cond, detail = '') {
  results.push(!!cond)
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`)
}

// ── Fake Supabase ────────────────────────────────────────────────────────────
// profiles behaves like Postgres with a primary key on id: upsert with
// ignoreDuplicates is INSERT ... ON CONFLICT DO NOTHING. Every other write, to
// any table, is recorded so the tests can prove nothing else was touched.
function fakeSupabase() {
  const db = { profiles: {}, upserts: [], otherWrites: [], failNext: 0 }
  const chain = (result) => new Proxy({}, {
    get(_t, prop) {
      if (prop === 'then') return (res, rej) => Promise.resolve(result).then(res, rej)
      return () => chain(result)
    },
  })
  db.client = {
    from(table) {
      const other = (verb) => (...args) => { db.otherWrites.push({ table, verb, args }); return chain({ data: null, error: null }) }
      return {
        upsert(row, opts) {
          db.upserts.push({ table, row, opts })
          return {
            select: async () => {
              await sleep(5)
              if (db.failNext > 0) { db.failNext--; return { data: null, error: { message: 'network down' } } }
              if (table !== 'profiles') { db.otherWrites.push({ table, verb: 'upsert', args: [row] }); return { data: [], error: null } }
              if (row.id in db.profiles) {
                if (opts?.ignoreDuplicates) return { data: [], error: null }
                db.profiles[row.id] = { ...db.profiles[row.id], ...row }
                return { data: [{ id: row.id }], error: null }
              }
              db.profiles[row.id] = { plan: 'free', has_met_micheli: false, ...row }
              return { data: [{ id: row.id }], error: null }
            },
          }
        },
        insert: other('insert'),
        update: other('update'),
        delete: other('delete'),
        select: () => chain({ data: null, error: null }),
      }
    },
  }
  return db
}

process.env.SC_TEST_NO_LISTEN = '1'
process.env.OPENAI_API_KEY = process.env.OPENAI_API_KEY || 'sk-test-dummy'
process.env.SUPABASE_URL = ''
process.env.SUPABASE_ANON_KEY = ''
process.env.SUPABASE_SERVICE_KEY = ''
process.env.SUPABASE_SERVICE_ROLE_KEY = ''
process.env.EVENTS_ENABLED = ''
const { app, __test } = await import('../server.js')
const http = app.listen(3150)
const wsSrv = __test.server.listen(3151)
await sleep(100)

let db = fakeSupabase()
const USER = randomUUID()
const users = { good: { id: USER, email: null } }
const verifier = async (t) => users[t] ?? null

function resetWorld() {
  db = fakeSupabase()
  __test.setDataClients({ service: () => db.client, token: () => db.client })
  __test.setProfileSeams({ verifyUser: verifier })
  __test.resetKnownProfiles()
}
async function ensure(token = 'good', diet) {
  const res = await fetch('http://127.0.0.1:3150/api/profile/ensure', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(diet === undefined ? {} : { diet }),
  })
  let json = null
  try { json = await res.json() } catch { /* ignore */ }
  return { status: res.status, json }
}
const profileUpserts = () => db.upserts.filter((u) => u.table === 'profiles').length
const freeCooksLeft = (userId) => __test.FREE_COOKS_PER_MONTH -
  db.otherWrites.filter((w) => w.table === 'cooks' && JSON.stringify(w.args).includes(userId)).length

// A1. No sign-in: refused, nothing written.
{
  resetWorld()
  const r = await ensure(null)
  check('no token: 401', r.status === 401, `${r.status}`)
  const bad = await ensure('forged')
  check('bad token: 401', bad.status === 401, `${bad.status}`)
  check('no token: nothing written', db.upserts.length === 0 && db.otherWrites.length === 0)
}

// A2. Auth user with no profile: the first call creates one, with signup diet.
{
  resetWorld()
  const r = await ensure('good', { celiac: true, kosher: true, allergies: ['peanuts', ' sesame '] })
  check('first call: ok', r.status === 200 && r.json?.ok === true, JSON.stringify(r.json))
  check('first call: created', r.json?.created === true)
  const row = db.profiles[USER]
  check('profile row exists', !!row)
  check('diet saved', row?.celiac === true && row?.kosher === true && row?.gluten_free === false && row?.dairy_free === false)
  check('allergies saved', JSON.stringify(row?.allergies) === JSON.stringify(['peanuts', 'sesame']), JSON.stringify(row?.allergies))
  check('insert only: ignoreDuplicates', db.upserts[0]?.opts?.ignoreDuplicates === true && db.upserts[0]?.opts?.onConflict === 'id')
  check('plan is never set by ensure', !('plan' in (db.upserts[0]?.row ?? {})))
  check('free cooks still 3', freeCooksLeft(USER) === 3, `${freeCooksLeft(USER)}`)
  check('no other table touched', db.otherWrites.length === 0, JSON.stringify(db.otherWrites))

  const again = await ensure('good', { celiac: false })
  check('second call: ok', again.json?.ok === true)
  check('second call: did not create another', again.json?.created === false && Object.keys(db.profiles).length === 1)
  check('second call: no second write', profileUpserts() === 1, `${profileUpserts()}`)
  check('free cooks still 3 after second call', freeCooksLeft(USER) === 3)
}

// A3. Existing profile (e.g. a server restart forgot it): never overwritten.
{
  resetWorld()
  const saved = { id: USER, plan: 'plus', gluten_free: true, dairy_free: true, kosher: false, celiac: true, allergies: ['shellfish'], has_met_micheli: true }
  db.profiles[USER] = { ...saved }
  const r = await ensure('good', { celiac: false, gluten_free: false, allergies: [] })
  check('existing profile: ok', r.json?.ok === true)
  check('existing profile: not created', r.json?.created === false)
  check('existing profile: unchanged', JSON.stringify(db.profiles[USER]) === JSON.stringify(saved), JSON.stringify(db.profiles[USER]))
}

// A4. A failed insert answers not-ok, and the next call tries again.
{
  resetWorld()
  db.failNext = 1
  const r = await ensure('good', { celiac: true })
  check('failed insert: not ok', r.status === 503 && r.json?.ok === false, `${r.status} ${JSON.stringify(r.json)}`)
  check('failed insert: no row', !(USER in db.profiles))
  const retry = await ensure('good', { celiac: true })
  check('retry after failure: created', retry.json?.ok === true && retry.json?.created === true)
  check('retry after failure: diet saved', db.profiles[USER]?.celiac === true)
}

// A5. Junk in the diet payload is cleaned, never stored as-is.
{
  resetWorld()
  await ensure('good', { celiac: 'yes', allergies: ['a'.repeat(500), 7, null, ...Array(40).fill('x')], plan: 'plus', id: 'someone-else' })
  const row = db.profiles[USER]
  check('junk diet: only true counts', row?.celiac === false)
  check('junk diet: allergies capped', Array.isArray(row?.allergies) && row.allergies.length <= 20 && row.allergies.every((a) => typeof a === 'string' && a.length <= 60))
  check('junk diet: cannot set plan or id', row?.plan === 'free' && !('someone-else' in db.profiles))
}

// A6. Any other signed-in request also creates a missing profile (plus sync).
{
  resetWorld()
  __test.setPlusSeams({ verifyUser: verifier, revenueCatPlan: async () => 'free', planWriter: async () => true })
  const res = await fetch('http://127.0.0.1:3150/api/plus/sync', { method: 'POST', headers: { Authorization: 'Bearer good' } })
  check('plus sync still answers', res.status === 200, `${res.status}`)
  check('plus sync created the missing profile', USER in db.profiles)
  check('plus sync: free cooks still 3', freeCooksLeft(USER) === 3)
}

// A7. The voice session creates a missing profile before it reads it.
{
  resetWorld()
  const order = []
  __test.setVoiceSeams({
    verifyUser: async (t) => { order.push('verify'); return users[t] ?? null },
    loadProfile: async () => { order.push('loadProfile'); return db.profiles[USER] ?? null },
    loadCookState: async () => null,
    loadMemory: async () => null,
    loadCaresParents: async () => [],
    recordCook: async () => { order.push('recordCook'); return true },
    monthlyCookCount: async () => 0,
    realtimeUrl: () => 'ws://127.0.0.1:3159', // nothing listens: the session ends
  })
  const ws = new WebSocket('ws://127.0.0.1:3151/ws/realtime')
  ws.on('error', () => {})
  await new Promise((r) => ws.once('open', r))
  ws.send(JSON.stringify({ type: 'auth', token: 'good' }))
  await sleep(250)
  try { ws.close() } catch { /* ignore */ }
  check('voice: profile created', USER in db.profiles)
  check('voice: created before it is read', order.indexOf('loadProfile') > 0 && profileUpserts() >= 1, order.join(','))
  check('voice: no cook charged', !order.includes('recordCook'))
  __test.resetVoiceSeams()
}

__test.resetDataClients()
__test.resetProfileSeams()
http.close()
wsSrv.close()

// ── Part B: the app ──────────────────────────────────────────────────────────
const OUT = new URL('./.compiled-profileauth/', import.meta.url).pathname
mkdirSync(OUT, { recursive: true })
execSync(
  `npx tsc src/lib/profileGate.ts ` +
  `--outDir ${OUT} --module esnext --target es2020 --moduleResolution bundler --strict --skipLibCheck`,
  { stdio: 'inherit' }
)
const { makeProfileGate, finishCodeSignIn, screenFor } = await import(pathToFileURL(`${OUT}profileGate.js`).href)

function fakeGateDeps({ answers = [], pending = null, stored = {} } = {}) {
  const d = { calls: [], pending, stored: { ...stored } }
  d.deps = {
    async call(token, diet) { d.calls.push({ token, diet }); await sleep(5); return answers.length ? answers.shift() : true },
    readPending: () => d.pending ?? {},
    clearPending: () => { d.pending = null },
    readReady: (id) => !!d.stored[id],
    writeReady: (id) => { d.stored[id] = true },
  }
  return d
}

// B1. Seven sign-in events at once: one server call.
{
  const d = fakeGateDeps({ pending: { celiac: true } })
  const gate = makeProfileGate(d.deps)
  const oks = await Promise.all(Array.from({ length: 7 }, () => gate.ensure('u1', 'tok')))
  check('app: 7 events, 1 call', d.calls.length === 1, `${d.calls.length}`)
  check('app: all report ok', oks.every(Boolean))
  check('app: diet sent with the call', d.calls[0]?.diet?.celiac === true)
  check('app: signup answers cleared after ok', d.pending === null)
  check('app: ready remembered for next launch', d.stored.u1 === true && gate.isReady('u1'))
}

// B2. A failed ensure: not ready, answers kept, next try calls again.
{
  const d = fakeGateDeps({ answers: [false, true], pending: { kosher: true } })
  const gate = makeProfileGate(d.deps)
  check('app: failure reports not ok', (await gate.ensure('u1', 'tok')) === false)
  check('app: failure is not ready', !gate.isReady('u1') && !d.stored.u1)
  check('app: failure keeps signup answers', d.pending?.kosher === true)
  check('app: retry calls again and succeeds', (await gate.ensure('u1', 'tok')) === true && d.calls.length === 2)
}

// B3. Next launch with a profile already confirmed: no wait, no call.
{
  const d = fakeGateDeps({ stored: { u1: true } })
  const gate = makeProfileGate(d.deps)
  check('app: confirmed earlier, ready at once', gate.isReady('u1'))
  check('app: confirmed earlier, no call', (await gate.ensure('u1', 'tok')) === true && d.calls.length === 0)
}

// B4. Code accepted but the profile failed: do not move forward.
{
  let forward = 0
  const r = await finishCodeSignIn(async () => false, () => { forward++ })
  check('failed insert does not navigate forward', forward === 0)
  check('failed insert asks for retry', r === 'retry')
  const ok = await finishCodeSignIn(async () => true, () => { forward++ })
  check('ok profile moves forward once', ok === 'signed-in' && forward === 1)
  const threw = await finishCodeSignIn(async () => { throw new Error('offline') }, () => { forward++ })
  check('a thrown error also stays put', threw === 'retry' && forward === 1)
}

// B5. Which screen shows: never the fridge before the profile is ok.
{
  check('screen: no session, sign in', screenFor(false, 'none') === 'signin')
  check('screen: checking, setup', screenFor(true, 'checking') === 'setup')
  check('screen: failed, setup (still signed in)', screenFor(true, 'failed') === 'setup')
  check('screen: ready, fridge', screenFor(true, 'ready') === 'app')
}

// B6. The app is wired to all of the above.
{
  const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8')
  const auth = read('src/hooks/useAuth.ts')
  const form = read('src/components/EmailCodeForm.tsx')
  const guard = read('src/components/ProtectedRoute.tsx')
  const appTsx = read('src/App.tsx')
  check('useAuth calls the server ensure', /\/api\/profile\/ensure/.test(auth))
  check('useAuth no longer inserts profiles itself', !/from\('profiles'\)\.insert/.test(auth))
  check('useAuth ensures on launch and on sign-in', (auth.match(/ensureProfileFor\(/g) || []).length >= 3)
  check('code form waits for the profile', /finishCodeSignIn\(/.test(form))
  check('code form has a Retry button', /Retry/.test(form))
  check('no sign-out added on failure', !/signOut/.test(form) && !/signOut/.test(guard))
  check('fridge guarded by screenFor', /screenFor\(/.test(guard))
  check('login/signup only leave once the profile is ready', (appTsx.match(/profileReady \?/g) || []).length === 2)
}

const failed = results.filter((r) => !r).length
console.log(`\n${results.length - failed}/${results.length} passed`)
process.exit(failed ? 1 : 0)
