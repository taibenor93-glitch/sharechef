// Every real cook counts exactly once. Run: node tests/cook-count-once.test.mjs
//
// Why this exists (Dec 23 2026): a cook's first connection dropped after the
// greeting, the user came back and cooked, and the cook was never counted: the
// server assumed any returning cook had been counted already.
//
// Runs the real /ws/realtime handler AND the real database functions, against a
// fake OpenAI and a small fake of the database's HTTP API (with a primary key,
// like the real one). No network, no Supabase.
import http from 'node:http'
import { WebSocket, WebSocketServer } from 'ws'
import { setTimeout as sleep } from 'node:timers/promises'

const results = []
function check(name, cond, detail = '') {
  results.push({ name, pass: !!cond })
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`)
}
const MINUTE = 60 * 1000
const U = '11111111-1111-4111-8111-111111111111'

// ── Fake database ────────────────────────────────────────────────────────────
let db, slowCooks = 0, failCookInserts = 0, noCookIdColumn = false
const cooks = () => db.cooks.filter((c) => c.user_id === U)
const uuid = () => crypto.randomUUID()
const pg = http.createServer((req, res) => {
  let body = ''
  req.on('data', (d) => { body += d })
  req.on('end', async () => {
    const url = new URL(req.url, 'http://x')
    const table = url.pathname.split('/').pop()
    const reply = (code, obj, headers = {}) => { res.writeHead(code, { 'content-type': 'application/json', ...headers }); res.end(req.method === 'HEAD' ? undefined : JSON.stringify(obj)) }
    const q = url.searchParams
    if (table === 'cooks' && slowCooks) await sleep(slowCooks)
    if (noCookIdColumn && ((q.get('select') || '').includes('cook_id') || body.includes('cook_id'))) return reply(400, { code: '42703', message: 'column cook_id does not exist' })
    if (table === 'try_bonus_cook' && req.method === 'POST') {
      const args = JSON.parse(body)
      const { p_user_id, p_cook_id, p_base_limit } = args
      if (db.bonusOffline) return reply(503, { message: 'unavailable' })
      if (p_user_id !== db.bonus || p_base_limit !== 3) return reply(200, false)
      if (p_cook_id !== null) {
        db.bonus = null
        db.cooks.push({ id: p_cook_id, user_id: p_user_id, started_at: new Date().toISOString() })
      }
      return reply(200, true)
    }
    if (req.method === 'POST') {
      const row = JSON.parse(body)
      if (table === 'cooks') {
        if (failCookInserts > 0) { failCookInserts--; return reply(503, { code: 'XX000', message: 'database busy' }) }
        const full = { id: row.id || uuid(), user_id: row.user_id, started_at: new Date().toISOString() }
        if (db.cooks.some((c) => c.id === full.id)) return reply(409, { code: '23505', message: 'duplicate key' })
        db.cooks.push(full); return reply(201, [])
      }
      if (table === 'cook_sessions') {
        const old = db.cook_sessions.find((r) => r.user_id === row.user_id)
        if (old) Object.assign(old, row)
        else db.cook_sessions.push({ lines: [], language: null, cook_id: null, updated_at: new Date().toISOString(), ...row })
      }
      return reply(201, [])
    }
    let rows = [...(db[table] || [])]
    for (const [k, v] of q) {
      if (v.startsWith('eq.')) rows = rows.filter((r) => String(r[k]) === v.slice(3))
      if (v.startsWith('gte.')) rows = rows.filter((r) => Date.parse(r[k]) >= Date.parse(v.slice(4)))
    }
    if (q.get('order') === 'started_at.desc') rows.sort((a, b) => Date.parse(b.started_at) - Date.parse(a.started_at))
    const total = rows.length
    if (q.get('limit')) rows = rows.slice(0, Number(q.get('limit')))
    const single = (req.headers.accept || '').includes('vnd.pgrst.object')
    if (single && rows.length === 0) return reply(406, { code: 'PGRST116', message: 'no rows', details: 'The result contains 0 rows' })
    reply(200, single ? rows[0] : rows, { 'content-range': `0-${Math.max(0, rows.length - 1)}/${total}` })
  })
})
await new Promise((r) => pg.listen(3142, '127.0.0.1', r))

process.env.SC_TEST_NO_LISTEN = '1'
process.env.OPENAI_API_KEY = 'sk-test-dummy'
process.env.OPENAI_BASE_URL = 'http://127.0.0.1:9' // memory summaries go nowhere
process.env.SUPABASE_URL = 'http://127.0.0.1:3142'
process.env.SUPABASE_ANON_KEY = 'anon'
process.env.SUPABASE_SERVICE_KEY = 'service'
process.env.SUPABASE_SERVICE_ROLE_KEY = ''
process.env.EVENTS_ENABLED = ''
const { __test } = await import('../server.js')

// ── Fake OpenAI ──────────────────────────────────────────────────────────────
let live = []
const ai = new WebSocketServer({ port: 3141 })
ai.on('connection', (ws) => ws.once('message', () => live.push(ws)))
let plan = 'free'
__test.setVoiceSeams({
  verifyUser: async (t) => (t ? { id: U, email: null } : null),
  loadProfile: async () => ({ id: U, plan, has_met_micheli: true }),
  loadMemory: async () => null,
  loadCaresParents: async () => [],
  realtimeUrl: () => 'ws://127.0.0.1:3141',
})
const srv = __test.server.listen(3140)
await sleep(50)

function reset() { db = { cooks: [], cook_sessions: [] }; live = []; plan = 'free'; slowCooks = 0; failCookInserts = 0; noCookIdColumn = false }
const past = (n, minutesAgo) => { for (let i = 0; i < n; i++) db.cooks.push({ id: uuid(), user_id: U, started_at: new Date(Date.now() - (minutesAgo + i) * MINUTE).toISOString() }) }
/** Moves the whole world back in time: everything saved so far gets older. */
const minutesPass = (m) => {
  for (const c of db.cooks) c.started_at = new Date(Date.parse(c.started_at) - m * MINUTE).toISOString()
  for (const s of db.cook_sessions) s.updated_at = new Date(Date.parse(s.updated_at) - m * MINUTE).toISOString()
}
async function open({ isReconnect = false } = {}) {
  const before = live.length
  const ws = new WebSocket('ws://127.0.0.1:3140/ws/realtime')
  const got = []
  ws.on('message', (d) => { try { got.push(JSON.parse(d.toString())) } catch { /* audio */ } })
  await new Promise((r) => ws.once('open', r))
  ws.send(JSON.stringify({ type: 'auth', token: 't', isReconnect }))
  for (let i = 0; i < 100 && live.length === before && ws.readyState === WebSocket.OPEN; i++) await sleep(10)
  const openai = live[before]
  const send = async (m) => { openai?.send(JSON.stringify(m)); await sleep(60) }
  return {
    ws, got, blocked: () => got.some((m) => m.type === 'sc.limit'), talked: () => !!openai,
    micheli: (t = 'Hi! What do you have?') => send({ type: 'response.output_audio_transcript.done', transcript: t }),
    user: (t = 'Eggs and tomatoes') => send({ type: 'conversation.item.input_audio_transcription.completed', transcript: t }),
    drop: async () => { ws.terminate(); await sleep(80) },
    end: async () => { ws.send(JSON.stringify({ type: 'end_session' })); ws.close(1000); await sleep(80) },
  }
}
const is = (name, n) => check(name, cooks().length === n, `counted ${cooks().length}, expected ${n}`)

console.log('\n-- Counts exactly once')
{ reset(); const a = await open(); await a.micheli(); await a.user(); await a.micheli(); await a.user(); await a.end(); is('a normal cook', 1) }
{ reset(); const a = await open(); await a.micheli(); await a.drop(); minutesPass(1.2); const b = await open(); await b.user(); await b.user(); await b.end(); is("app switch after the greeting, then a new start (Tai's test today)", 1) }
{ reset(); const a = await open(); await a.micheli(); await a.drop(); const b = await open({ isReconnect: true }); await b.user(); await b.end(); is('drop after the greeting, then automatic reconnect', 1) }
{ reset(); const a = await open(); await a.micheli(); await a.user(); await a.drop(); const b = await open({ isReconnect: true }); await b.user(); await b.end(); is('drop after talking, then automatic reconnect', 1) }
{ reset(); let s = await open(); await s.micheli(); for (let i = 0; i < 6; i++) { await s.drop(); s = await open({ isReconnect: true }); if (i > 1) await s.user() } await s.end(); is('six reconnects in one cook', 1) }
{ reset(); const a = await open(); await a.micheli(); await a.user(); for (const m of [8, 8, 6]) { await a.drop(); minutesPass(m); const b = await open({ isReconnect: true }); await b.user(); await b.drop() } is('a long cook with reconnects spread over 22 minutes', 1) }
{ reset(); const a = await open(); await a.micheli(); const b = await open({ isReconnect: true }); await Promise.all([a.user(), b.user()]); await a.drop(); await b.end(); is('old and new connection both alive, both hear the user', 1) }
{ reset(); slowCooks = 150; const a = await open(); await a.micheli(); a.user(); await sleep(70); await a.drop(); const b = await open({ isReconnect: true }); await b.user(); await sleep(900); await b.end(); is('drop while the count is still being saved', 1) }
{ reset(); const a = await open(); await a.user(); await a.end(); minutesPass(30); const b = await open(); await b.micheli(); await b.drop(); const c = await open({ isReconnect: true }); await c.user(); await c.end(); is('a second cook 30 minutes later, reconnected before talking', 2) }
{ reset(); failCookInserts = 1; const a = await open(); await a.user(); await a.user(); await a.end(); is('database hiccup on the first try, saved at the next words', 1) }

console.log('\n-- Silent sessions count zero')
{ reset(); const a = await open(); await a.micheli(); await a.end(); is('greeting only, then ended', 0) }
{ reset(); const a = await open(); await a.micheli(); await a.drop(); const b = await open({ isReconnect: true }); await b.micheli(); await b.drop(); const c = await open(); await c.micheli(); await c.end(); is('silent through a reconnect and a resume', 0) }
{ reset(); const a = await open(); await a.user('   '); await a.end(); is('blank sound with no words', 0) }

console.log('\n-- Reconnecting never bypasses 3 cooks a month')
{ reset(); past(3, 120); const a = await open(); check('a 4th cook is blocked', a.blocked() && !a.talked()); is('...and not counted', 3) }
{ reset(); past(3, 120); const a = await open({ isReconnect: true }); check('a 4th cook claiming to be a reconnect is blocked', a.blocked() && !a.talked()); is('...and not counted', 3) }
{ reset(); past(3, 120); db.cook_sessions.push({ user_id: U, lines: [{ who: 'chef', text: 'Hi' }], updated_at: new Date().toISOString(), language: null, cook_id: uuid() }); const a = await open(); check('a 4th cook resuming an uncounted session is blocked', a.blocked() && !a.talked()) }
{ reset(); past(2, 120); const a = await open(); await a.user(); await a.drop(); const b = await open({ isReconnect: true }); check('the 3rd cook itself can still reconnect', b.talked() && !b.blocked()); await b.end(); is('...and stays at 3', 3) }
{ reset(); past(2, 120); const a = await open(); await a.user(); await a.drop(); minutesPass(50); const b = await open({ isReconnect: true }); check('reconnecting to the 3rd cook 50 minutes later is a new cook: blocked', b.blocked() && !b.talked()) }
{ reset(); past(2, 120); const a = await open(); await a.micheli(); const b = await open(); await b.user(); await b.end(); minutesPass(12); await a.user(); await sleep(50); check('a silent session kept open past the 3rd cook is stopped when used', a.blocked()); is('...and not counted', 3) }
{ reset(); const seen = []; for (let i = 0; i < 5; i++) { const a = await open(); await a.micheli(); await a.drop(); const b = await open({ isReconnect: true }); await b.user(); seen.push(b.talked() && !b.blocked()); await b.end(); minutesPass(30) } check('5 cooks in a row, each dropped after the greeting: 3 allowed, 2 blocked', seen.join() === 'true,true,true,false,false', seen.join()); is('...and exactly 3 counted', 3) }

console.log('\n-- Plus')
{ reset(); plan = 'plus'; past(5, 120); const a = await open(); await a.micheli(); await a.drop(); const b = await open({ isReconnect: true }); await b.user(); check('Plus is never blocked', b.talked() && !b.blocked()); await b.end(); is('Plus cook with a reconnect is recorded once', 6) }
{ reset(); plan = 'plus'; const a = await open(); await a.user(); await a.drop(); minutesPass(90); const b = await open({ isReconnect: true }); await b.user(); await b.end(); is('a 90 minute Plus cook with a reconnect is recorded once', 1) }

console.log('\n-- If the new database column is missing')
{ reset(); noCookIdColumn = true; const a = await open(); await a.micheli(); await a.drop(); const b = await open({ isReconnect: true }); await b.user(); check('cooking still works', b.talked() && !b.blocked()); await b.end(); is('...and still counts once', 1) }

console.log('\n-- One-time courtesy cook')
{
  reset(); db.bonus = U; past(2, 120)
  const a = await open(); await a.user(); await a.end()
  check('regular third cook preserves the extra', db.bonus === U && cooks().length === 3)
  minutesPass(30)
  const b = await open(); await b.micheli(); await b.drop()
  check('a greeting and dropped call do not redeem', b.talked() && db.bonus === U && cooks().length === 3)
  const c = await open({ isReconnect: true }); await c.user(); await c.user(); await c.drop()
  check('fourth cook redeems once at first speech', db.bonus === null && cooks().length === 4)
  const d = await open({ isReconnect: true }); await d.user(); await d.end()
  check('resume of bonus cook does not count twice', d.talked() && !d.blocked() && cooks().length === 4)
  minutesPass(40)
  const e = await open()
  check('no fifth cook', e.blocked() && !e.talked())
  db.cooks = []; past(3, 120)
  check('no new bonus next month', (await open()).blocked())
}
{ reset(); db.bonus = uuid(); past(3, 120); check('other account cannot borrow a bonus', (await open()).blocked()) }
{ reset(); db.bonus = U; db.bonusOffline = true; past(3, 120); check('failed lookup preserves credit', (await open()).blocked() && db.bonus === U) }
{ reset(); db.bonus = U; plan = 'plus'; past(3, 120); const a = await open(); await a.user(); await a.end(); check('Plus does not consume bonus', db.bonus === U && cooks().length === 4) }
{
  reset(); db.bonus = U; past(3, 120); const a = await open(); const b = await open()
  await Promise.all([a.user(), b.user()]); await a.drop(); await b.end()
  check('overlapping starts record only one bonus cook', cooks().length === 4 && db.bonus === null)
}

const failed = results.filter((r) => !r.pass)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
process.exit(failed.length ? 1 : 0)
