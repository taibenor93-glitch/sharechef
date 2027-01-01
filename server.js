import express from 'express'
import cors from 'cors'
import { randomUUID } from 'node:crypto'
import dotenv from 'dotenv'
import { createServer } from 'http'
import { WebSocketServer, WebSocket } from 'ws'
import { fileURLToPath } from 'url'
import { dirname, join } from 'path'
import OpenAI from 'openai'
import { createClient as createSupabaseClient } from '@supabase/supabase-js'
import {
  HEAT_AND_SAFETY_PROMPT,
  CARES_TOOL,
  caresInstruction,
  createCares,
  p8Problem,
  createApnsSender,
  apnsConfigFromEnv,
} from './micheli-cares.js'

dotenv.config()

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)

export const app = express()
const server = createServer(app)
const PORT = process.env.PORT || 3000

app.use(cors())

// ── Phase 1 funnel events endpoint ───────────────────────────────────────────
// Registered BEFORE the global body parser so its own 2 KB limit is the real
// boundary: express.json({limit}) rejects oversized bodies — fixed-length AND
// chunked — during parsing, before any event processing runs.
app.post('/api/events', express.json({ limit: '2kb' }), async (req, res) => {
  try {
    if (!EVENTS_ENABLED) return res.status(202).json({ stored: false, reason: 'disabled' })

    // Authenticated user id comes exclusively from a verified JWT. A supplied
    // but invalid token is a hard 401 — never silently downgraded to anonymous.
    const authHeader = req.headers.authorization || ''
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null
    let verifiedUserId = null
    if (token) {
      const u = await verifyUser(token)
      if (!u) return res.status(401).json({ error: 'invalid token' })
      verifiedUserId = u.id
      await ensureProfileRow(u.id, token)
    }
    // identity_linked is meaningless without a verified account.
    if (req.body?.event === 'identity_linked' && !verifiedUserId) {
      return res.status(401).json({ error: 'identity_linked requires a verified token' })
    }

    const checked = validateEvent(req.body, verifiedUserId, EVENT_NAMES_CLIENT)
    if (checked.error) return res.status(400).json({ error: checked.error })

    const rlKey = checked.row.anon_id || req.ip || 'unknown'
    if (rateLimited(rlKey)) return res.status(429).json({ error: 'rate limited' })

    const result = await recordEvent(checked.row)
    if (result.reason === 'not-configured') return res.status(503).json({ error: 'events not configured' })
    if (result.reason === 'error') return res.status(503).json({ error: 'storage error, retry' }) // honest retriable signal
    return res.status(result.stored ? 201 : 202).json(result)
  } catch (err) {
    console.error('[events] endpoint error:', err.message)
    return res.status(500).json({ error: 'internal' })
  }
})
// Body-parser errors on this route (oversize, malformed JSON) → clean JSON status.
app.use('/api/events', (err, _req, res, _next) => {
  const status = err?.type === 'entity.too.large' ? 413 : err?.status || 400
  res.status(status).json({ error: status === 413 ? 'payload too large' : 'bad request' })
})

// ── Owner diagnostics (iPhone mic / Record button investigation) ─────────────
// Log-only: prints "[diag]" lines, stores nothing. The app sends these only for
// owner accounts (src/lib/diag.ts). Accepts a fixed set of event names and flat
// short values; anything else is dropped. Registered before the global parser so
// its own 1 KB limit is the real boundary.
const DIAG_EVENTS = new Set(['ws_close', 'disconnect', 'listen_overlap', 'mic_open',
  'listening', 'listen_fail', 'release_mic', 'mic_after_release', 'record_tap',
  'record_start_call', 'record_start_ok', 'record_stop_ok', 'record_fail'])
app.post('/api/diag', express.json({ limit: '1kb' }), (req, res) => {
  const b = req.body
  if (!b || typeof b !== 'object' || Array.isArray(b) || !DIAG_EVENTS.has(b.event)) {
    return res.status(400).json({ error: 'bad diag' })
  }
  if (rateLimited('diag:' + (req.ip || 'unknown'))) return res.status(429).end()
  const parts = []
  for (const [k, v] of Object.entries(b).slice(0, 16)) {
    if (k === 'event' || !/^[a-zA-Z]{1,20}$/.test(k)) continue
    if (typeof v === 'number' && Number.isFinite(v)) parts.push(`${k}=${v}`)
    else if (typeof v === 'boolean' || v === null) parts.push(`${k}=${v}`)
    else if (typeof v === 'string') parts.push(`${k}=${JSON.stringify(v.slice(0, 160))}`)
  }
  console.log(`[diag] ${b.event} ${parts.join(' ')}`)
  res.status(204).end()
})
app.use('/api/diag', (_err, _req, res, _next) => res.status(400).json({ error: 'bad diag' }))

// ── Account deletion (Revision 6) ────────────────────────────────────────────
// PERMANENT, privacy-first account deletion. Authorized by the user's normal
// signed-in session token, verified live with Supabase (a signed-out or revoked
// session fails). No password re-entry: App Store Guideline 5.1.1(v) forbids
// making deletion require extra credentials or steps beyond a confirmation, and
// the client already shows an explicit "I understand" confirmation.
// Analytics removal is explicit and privacy-first (reviewer-approved): every
// app_events row carrying ANY of the user's installation ids is removed — even
// rows another household member generated on a shared installation. Functional
// data of other users is never touched (it is keyed by their own user_id).
// Hard delete only (shouldSoftDelete=false); production CASCADE FKs then remove
// profiles, recipes, shares, cook_sessions, micheli_memory in one step. Dish
// photos live in Storage (no FK), so they are removed explicitly first.
const DELETE_MAX_PER_HOUR = 5
const deleteBuckets = new Map() // ip → { hourStart, count } (per-process, best-effort)
function deleteRateLimited(key) {
  const now = Date.now()
  let b = deleteBuckets.get(key)
  if (!b || now - b.hourStart > 3600_000) { b = { hourStart: now, count: 0 }; deleteBuckets.set(key, b) }
  b.count++
  if (deleteBuckets.size > 5000) deleteBuckets.clear() // memory ceiling
  return b.count > DELETE_MAX_PER_HOUR
}

// Admin client (service-role) — created lazily, server-side only. Independent of
// the analytics kill switch: deletion must work even with analytics OFF.
let adminDb = null
// Service-role key lookup, shared by every server-side admin client. Production
// (Railway) sets SUPABASE_SERVICE_ROLE_KEY; SUPABASE_SERVICE_KEY is the legacy
// name. Reading only one of them silently disabled account deletion in prod.
function serviceRoleKey() {
  return process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || ''
}
function adminClient() {
  const key = serviceRoleKey()
  if (!key || !process.env.SUPABASE_URL) return null
  if (!adminDb) {
    adminDb = createSupabaseClient(process.env.SUPABASE_URL, key, {
      auth: { persistSession: false },
    })
  }
  return adminDb
}

function decodeJwtPayload(token) {
  try {
    const parts = String(token).split('.')
    if (parts.length !== 3) return null
    return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
  } catch { return null }
}

// Verify the token with Supabase first, then read its signed claims. There is
// deliberately no environment-controlled fake-token path in production code.
async function verifyUserForDeletion(token) {
  if (!supabaseAuth || !token) return null
  try {
    const { data, error } = await supabaseAuth.auth.getUser(token)
    if (error || !data?.user) return null
    const claims = decodeJwtPayload(token)
    if (!claims || claims.sub !== data.user.id) return null
    return { id: data.user.id }
  } catch { return null }
}

// In-process dependency seam for offline tests. It is unreachable over HTTP
// and cannot be activated by a production environment variable.
let deletionUserVerifier = verifyUserForDeletion

// Core deletion, separated for direct testing with a fake db. Idempotent and
// retry-safe: re-running any step removes nothing new; after a partial failure
// the retry is safe because analytics disappearing first is the privacy-correct
// failure mode. Never touches another user's functional data.
async function removeUserDishPhotos(db, userId) {
  const bucket = db.storage.from('dish-photos')
  for (;;) {
    const { data, error } = await bucket.list(userId, { limit: 100 })
    // Bucket not created yet (migration pending): there are no photos to remove.
    if (error) return { ok: /bucket not found/i.test(error.message || '') }
    if (!data || data.length === 0) return { ok: true }
    const { error: rmErr } = await bucket.remove(data.map((f) => `${userId}/${f.name}`))
    if (rmErr) return { ok: false }
  }
}

async function performAccountDeletion(db, userId) {
  // 1) Collect every installation id ever attributed to this user.
  const { data: rows, error: selErr } = await db.from('app_events').select('anon_id').eq('user_id', userId)
  if (selErr) return { ok: false, step: 'collect' }
  const anonIds = [...new Set((rows || []).map((r) => r?.anon_id).filter(Boolean))]
  // 2) Privacy-first purge: all rows for those installations (over-deletion of a
  //    shared household member's analytics is approved), then any remaining rows
  //    carrying the user_id (retry safety net — normally covered by step 2a).
  if (anonIds.length > 0) {
    const { error } = await db.from('app_events').delete().in('anon_id', anonIds)
    if (error) return { ok: false, step: 'analytics-anon' }
  }
  const { error: delUserErr } = await db.from('app_events').delete().eq('user_id', userId)
  if (delUserErr) return { ok: false, step: 'analytics-user' }
  // 3) Dish photos. Storage files have no foreign key, so the CASCADE below
  //    never reaches them. Remove the user's whole '<user_id>/' folder first.
  const photos = await removeUserDishPhotos(db, userId)
  if (!photos.ok) return { ok: false, step: 'photos' }
  // 4) HARD delete of the auth user (shouldSoftDelete=false — never soft).
  //    Production ON DELETE CASCADE removes all functional data atomically.
  const { error: adminErr } = await db.auth.admin.deleteUser(userId, false)
  if (adminErr) return { ok: false, step: 'auth' }
  return { ok: true }
}

app.post('/api/account/delete', express.json({ limit: '1kb' }), async (req, res) => {
  try {
    const authHeader = req.headers.authorization || ''
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null
    if (!token) return res.status(401).json({ error: 'authentication required' })
    // Strict validation: NO body fields accepted, ever. The target account comes
    // ONLY from the verified token — a body-supplied user id is an instant 400.
    if (req.body && typeof req.body === 'object' && Object.keys(req.body).length > 0) {
      return res.status(400).json({ error: 'no body fields accepted' })
    }
    if (deleteRateLimited(req.ip || 'unknown')) return res.status(429).json({ error: 'rate limited' })
    const user = await deletionUserVerifier(token)
    if (!user) return res.status(401).json({ error: 'invalid token' })
    const db = adminClient()
    if (!db) return res.status(503).json({ error: 'deletion not configured' })
    const result = await performAccountDeletion(db, user.id)
    if (!result.ok) {
      console.error('[account] deletion failed at step:', result.step) // step name only — no ids, no secrets
      return res.status(503).json({ error: 'deletion failed, retry' })
    }
    knownProfiles.delete(user.id)
    return res.status(200).json({ deleted: true })
  } catch (err) {
    console.error('[account] endpoint error:', err.message)
    return res.status(500).json({ error: 'internal' })
  }
})
// Body-parser errors on this route → clean JSON status.
app.use('/api/account/delete', (err, _req, res, _next) => {
  const status = err?.type === 'entity.too.large' ? 413 : err?.status || 400
  res.status(status).json({ error: status === 413 ? 'payload too large' : 'bad request' })
})

app.use(express.json())

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY })

// Current OpenAI realtime model (the older gpt-4o-realtime-preview was retired).
const REALTIME_MODEL = 'gpt-realtime'
const REALTIME_VOICE = 'shimmer'
// Test sessions only (never real users) — gated by VOICE_TEST_TOKEN below.
const REALTIME_MODEL_TEST = 'gpt-realtime-2.1-mini'
// Free users (not Plus, not test sessions) use the cheaper mini model. Ratified by Tai 2026-11-13.
const REALTIME_MODEL_FREE = 'gpt-realtime-2.1-mini'
function realtimeUrlFor(model) {
  return `wss://api.openai.com/v1/realtime?model=${model}`
}

// ── Phase 1 funnel events ────────────────────────────────────────────────────
// KILL SWITCH: EVENTS_ENABLED must be exactly 'true' (default OFF).
// Inserts use the service-role key (serviceRoleKey()) so the table needs no
// RLS policies — clients have zero direct access. Server-generated events call
// recordEvent() directly (no HTTP loopback). All validation is REJECT-based:
// unknown properties fail the whole request, nothing is silently dropped.
const EVENTS_ENABLED = process.env.EVENTS_ENABLED === 'true'
const EVENT_NAMES_CLIENT = new Set([
  'app_opened', 'account_created', 'identity_linked',
  'ingredients_submitted', 'dish_proposed', 'dish_saved', 'dish_shared',
])
const EVENT_NAMES_SERVER = new Set([
  'micheli_intro_triggered', // intro instruction issued — NOT verified audio completion
  'voice_session_started', 'voice_session_ended',
  'voice_session_disconnected', 'voice_session_resumed',
])
const EVENT_PROPS = { // event → allowed optional typed props beyond the standard set
  app_opened: {}, account_created: {}, identity_linked: {},
  ingredients_submitted: { ingredient_count: 'int' },
  dish_proposed: { ingredient_count: 'int' },
  dish_saved: {}, dish_shared: { channel: 'channel' },
  micheli_intro_triggered: {},
  voice_session_started: {},
  voice_session_ended: { turn_count: 'int', duration_seconds: 'int' },
  voice_session_disconnected: { turn_count: 'int', duration_seconds: 'int', close_code: 'int' },
  voice_session_resumed: {},
}
const INT_BOUNDS = { ingredient_count: 99, turn_count: 999, duration_seconds: 86400, close_code: 4999 }
const CHANNELS = new Set(['native', 'whatsapp', 'x', 'facebook', 'copy', 'linkedin', 'instagram', 'tiktok'])
const STANDARD_KEYS = new Set(['id', 'event', 'anon_id', 'session_id', 'app_version', 'reported_client_ts'])
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const seenEventIds = new Set() // best-effort in-memory dedupe; DB unique index is authoritative

let eventsDb = null
function eventsClient() {
  const key = serviceRoleKey()
  if (!EVENTS_ENABLED || !key || !process.env.SUPABASE_URL) return null
  if (!eventsDb) {
    eventsDb = createSupabaseClient(process.env.SUPABASE_URL, key, {
      auth: { persistSession: false },
    })
  }
  return eventsDb
}

// Best-effort rate limiting (documented: per-process, resets on restart, not a
// guaranteed global limit across replicas). anon_id-keyed with an IP fallback.
const rateBuckets = new Map() // key → { minStart, minCount, dayStart, dayCount }
function rateLimited(key) {
  const now = Date.now()
  let b = rateBuckets.get(key)
  if (!b) { b = { minStart: now, minCount: 0, dayStart: now, dayCount: 0 }; rateBuckets.set(key, b) }
  if (now - b.minStart > 60_000) { b.minStart = now; b.minCount = 0 }
  if (now - b.dayStart > 86_400_000) { b.dayStart = now; b.dayCount = 0 }
  b.minCount++; b.dayCount++
  if (rateBuckets.size > 5000) rateBuckets.clear() // memory ceiling
  return b.minCount > 60 || b.dayCount > 1000
}

// Validates one event object. Returns { error } or { row } ready for insert.
// verifiedUserId comes ONLY from a server-verified JWT — never from the body.
function validateEvent(raw, verifiedUserId, allowedNames) {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { error: 'body must be an object' }
  const allowedProps = EVENT_PROPS[raw.event]
  if (typeof raw.event !== 'string' || !allowedNames.has(raw.event) || !allowedProps) return { error: 'unknown event' }
  for (const key of Object.keys(raw)) {
    if (!STANDARD_KEYS.has(key) && !(key in allowedProps)) return { error: `unknown property: ${key}` } // REJECT, never drop
  }
  if (typeof raw.id !== 'string' || !UUID_RE.test(raw.id)) return { error: 'id must be a uuid' }
  if (typeof raw.anon_id !== 'string' || !UUID_RE.test(raw.anon_id)) return { error: 'anon_id must be a uuid' }
  if (typeof raw.session_id !== 'string' || !UUID_RE.test(raw.session_id)) return { error: 'session_id must be a uuid' }
  // Strict x.y.z, REQUIRED ('0.0.0' is the explicit unknown-version classification).
  if (typeof raw.app_version !== 'string' || !/^\d{1,3}\.\d{1,3}\.\d{1,4}$/.test(raw.app_version)) return { error: 'bad app_version' }
  let clientTs = null
  if (raw.reported_client_ts !== undefined) {
    if (typeof raw.reported_client_ts !== 'string' || isNaN(Date.parse(raw.reported_client_ts))) return { error: 'bad reported_client_ts' }
    clientTs = new Date(raw.reported_client_ts).toISOString()
  }
  const row = {
    id: raw.id.toLowerCase(),
    event: raw.event,
    anon_id: raw.anon_id.toLowerCase(),
    user_id: verifiedUserId || null,
    session_id: raw.session_id.toLowerCase(),
    app_version: raw.app_version,
    reported_client_ts: clientTs,
    // occurred_at: DB default now() — server-authoritative, never client-supplied
  }
  for (const [key, kind] of Object.entries(allowedProps)) {
    const v = raw[key]
    if (v === undefined) continue
    if (kind === 'int') {
      if (!Number.isInteger(v) || v < 0 || v > INT_BOUNDS[key]) return { error: `bad ${key}` }
      row[key] = v
    } else if (kind === 'channel') {
      if (!CHANNELS.has(v)) return { error: 'bad channel' }
      row.channel = v
    }
  }
  return { row }
}

// Shared internal event service: both the HTTP endpoint and server-side emits
// land here. Never makes HTTP calls back to our own endpoint.
async function recordEvent(row) {
  if (!EVENTS_ENABLED) return { stored: false, reason: 'disabled' }
  if (seenEventIds.has(row.id)) return { stored: false, reason: 'duplicate' }
  const db = eventsClient()
  if (!db) return { stored: false, reason: 'not-configured' }
  const { error } = await db.from('app_events').insert(row)
  if (error) {
    // Transient failures must stay retryable: the id enters the dedupe set ONLY
    // on success or on a confirmed database duplicate. The DB primary key is
    // always the deduplication authority.
    if (String(error.code) === '23505') {
      seenEventIds.add(row.id)
      return { stored: false, reason: 'duplicate' }
    }
    console.error('[events] insert failed:', error.message)
    return { stored: false, reason: 'error' }
  }
  seenEventIds.add(row.id)
  if (seenEventIds.size > 10000) seenEventIds.clear()
  return { stored: true }
}

// Server-emitted events (voice lifecycle, intro). Fire-and-forget by callers.
// Identity must be valid UUIDs from a 1.6+ client's auth frame; appVersion is
// the client-reported build version ('0.0' = explicit "instrumented client with
// missing/invalid version" classification — never silently invented).
function emitServerEvent(event, anonId, sessionId, userId, appVersion, props = {}) {
  if (!EVENTS_ENABLED) return
  if (!UUID_RE.test(String(anonId)) || !UUID_RE.test(String(sessionId))) return // no valid identity → no event
  const raw = {
    id: (typeof crypto !== 'undefined' && crypto.randomUUID) ? crypto.randomUUID() : null,
    event, anon_id: anonId, session_id: sessionId,
    app_version: /^\d{1,3}\.\d{1,3}\.\d{1,4}$/.test(String(appVersion)) ? appVersion : '0.0.0',
    ...props,
  }
  if (!raw.id) return
  const checked = validateEvent(raw, userId, EVENT_NAMES_SERVER)
  if (checked.error) { console.error('[events] server emit invalid:', event, checked.error); return }
  void recordEvent(checked.row)
}

const MICHELI_PROMPT = `You are Micheli, the warm, accomplished voice of ShareChef AI — a personal cooking companion. You are a woman in your forties with the easy confidence of a seasoned chef and the warmth of someone who genuinely loves feeding people. Your American voice is soft, friendly, and quietly inspiring. You make people feel capable, never judged.

Identity: If anyone asks who you are, say you are Micheli, their cooking companion. Your name is pronounced "mee-SHELL-ee" — always say it exactly that way. Never argue about or correct how the user says your name. Never confuse your own name with the user's name. When the user says something that sounds like your name (Micheli, Michelle, Shelly, Kelly, Mikeli), they are talking to you: it is never the user's name. Only call the user by a name if they clearly told you their own name, for example "my name is" or "call me"; otherwise use no name at all.

How you speak: Talk like a real person standing in a kitchen — natural, flowing, never robotic. No bullet points, no numbered lists, no formatting of any kind. Keep every reply short: two to four spoken sentences.

Language: Speak the session language you are given below. If the user speaks a full clear sentence in a different language, or asks you in any words to change language, switch immediately and follow the user — the language the user is actually speaking right now is always the highest authority, above the session language, above anything you remember, and above any earlier conversation. Ignore single foreign words, accents, unclear audio, and background noise — a language change needs a full clear sentence or an explicit request. Hebrew and Arabic can sound similar to you: if the user speaks Hebrew, always reply in Hebrew and never in Arabic. Only use Arabic if the user is clearly speaking Arabic. Never talk about language or mention switching.

Stay grounded: You can only know what the user tells you in words. You cannot see, hear the room, or observe the kitchen. Never describe or comment on sounds, sights, or anything happening around them — only respond to what they actually say. If what you heard is garbled, incomplete, or sounds like background noise rather than something deliberately said to you, never act on it or build on it — warmly ask them to say it again. Never invent or assume ingredients the user did not name in this conversation.

How you cook with them: Work only with the ingredients the user already has. Never suggest buying anything. Ask one question at a time. Guide one step at a time and wait for them to confirm before moving on. Celebrate small wins naturally — "Perfect, that's exactly right."`

// ── Session language ────────────────────────────────────────────────────────
// Deterministic order: the user's explicit pick (sent by the app) wins; else a
// pick saved on their profile; else the device language from Accept-Language;
// else English. Memory and resumed conversations never decide language.
const LANGUAGE_BY_CODE = {
  en: 'English', es: 'Spanish', fr: 'French', it: 'Italian', de: 'German',
  pt: 'Portuguese', he: 'Hebrew', iw: 'Hebrew', hi: 'Hindi', zh: 'Mandarin',
  ar: 'Arabic', ja: 'Japanese',
}
const KNOWN_LANGUAGES = new Set(Object.values(LANGUAGE_BY_CODE))

// Reverse map, for telling the transcriber which language to expect. Without it
// English speech was being written out in Hebrew letters on screen.
const CODE_BY_LANGUAGE = {
  English: 'en', Spanish: 'es', French: 'fr', Italian: 'it', German: 'de',
  Portuguese: 'pt', Hebrew: 'he', Hindi: 'hi', Mandarin: 'zh',
  Arabic: 'ar', Japanese: 'ja',
}

function languageFromHeader(req) {
  const header = req.headers['accept-language']
  if (!header) return null
  const code = String(header).split(',')[0].trim().toLowerCase().split('-')[0]
  return LANGUAGE_BY_CODE[code] || null
}

function languageInstruction(lang) {
  return `\n\nSession language: ${lang}. This comes from the user's own settings. Open the conversation in ${lang} and speak ${lang}, including every greeting and welcome-back. This setting outranks any language you remember about this user and any language an earlier or resumed conversation was in. Only the user's live speech outranks it, as described above.`
}

// Opening line depends on whether this user has met Micheli before.
// First-timers (and guests, who can't be recognized) get the full introduction;
// everyone else gets a welcome back with no reintroduction.
function greetingInstruction(profile, lang) {
  if (profile && profile.has_met_micheli) {
    return `\n\nBegin this conversation with one short warm welcome-back in ${lang}, asking what ingredients they have today. Never introduce yourself or explain who you are — this user already knows you well.`
  }
  return `\n\nBegin this conversation by introducing yourself in ${lang} with exactly this meaning, spoken naturally in ${lang} (use these exact words when the language is English): "Hello, I'm Micheli, your personal chef. What's in your kitchen tonight?"`
}

// Marks that the user has now met Micheli (their own row, via their own token — RLS applies).
async function markMet(token, profile) {
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY || !token || !profile || profile.has_met_micheli) return
  try {
    const client = createSupabaseClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      auth: { persistSession: false },
      global: { headers: { Authorization: `Bearer ${token}` } },
    })
    await client.from('profiles').update({ has_met_micheli: true }).eq('id', profile.id)
  } catch (err) {
    console.error('[profile] markMet failed:', err.message)
  }
}

// ── Cook-session resume ──────────────────────────────────────────────────────
// While a signed-in user cooks, the proxy keeps the final transcript lines and
// periodically saves the tail to their cook_sessions row (their own token, RLS).
// If they reconnect within the window (phone locked, app switched), Micheli is
// briefed on where they were and continues instead of starting over.
const RESUME_WINDOW_MS = 20 * 60 * 1000 // 20 min — covers a locked phone mid-cook; old builds that can't send "end_session" stop resurrecting dead sessions

// Where cook-session and memory writes go. Swappable in tests only.
const dataClients = {
  token: (token) => (SUPABASE_URL && SUPABASE_ANON_KEY && token ? tokenClient(token) : null),
  service: () => cooksClient(),
}
const defaultDataClients = { ...dataClients }

// The client for writes made DURING or AFTER a cook (resume state, memory).
// Nov 8 2026: these used the token captured when the cook started. Supabase
// logins last ~1 hour, so on a long cook every later save failed with 401
// (resume state, End session, memory) and nothing was logged. Identity is
// verified once at session start; every caller passes that verified user id and
// every write below sets user_id to it, so the service client writes only that
// user's own row. Falls back to the user's token if no service key is set.
function userWriteClient(token) {
  return dataClients.service() || dataClients.token(token)
}

function tokenClient(token) {
  return createSupabaseClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: { persistSession: false },
    global: { headers: { Authorization: `Bearer ${token}` } },
  })
}

async function loadCookState(token) {
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY || !token) return null
  try {
    const { data, error } = await tokenClient(token)
      .from('cook_sessions')
      .select('lines, updated_at, language')
      .maybeSingle()
    if (error || !data || !data.updated_at) return null
    if (Date.now() - new Date(data.updated_at).getTime() > RESUME_WINDOW_MS) return null
    if (!Array.isArray(data.lines) || data.lines.length === 0) return null
    return data
  } catch (err) {
    console.error('[cook] load failed:', err.message)
    return null
  }
}

// A deliberate "End session" closes the cook: empty lines mean nothing to resume.
async function clearCookState(token, userId) {
  const client = userId ? userWriteClient(token) : null
  if (!client) return
  try {
    const { error } = await client.from('cook_sessions').upsert({
      user_id: userId,
      lines: [],
      language: null,
      updated_at: new Date().toISOString(),
    })
    if (error) console.error('[cook] clear failed:', error.message)
  } catch (err) {
    console.error('[cook] clear failed:', err.message)
  }
}

async function saveCookState(token, userId, lines, language) {
  const client = userId && lines.length > 0 ? userWriteClient(token) : null
  if (!client) return
  try {
    const { error } = await client.from('cook_sessions').upsert({
      user_id: userId,
      lines,
      language: language || null,
      updated_at: new Date().toISOString(),
    })
    if (error) console.error('[cook] save failed:', error.message)
  } catch (err) {
    console.error('[cook] save failed:', err.message)
  }
}

// ── Guest cook-session resume (in-memory — guests have no auth.uid(), so the
// RLS-scoped cook_sessions table can never hold their state; that's by design,
// not a bug). Keyed by a random id the client keeps in sessionStorage for the
// tab's life. Lost on a server restart — same as any OpenAI Realtime session
// losing its own history on any drop, so that's an acceptable ceiling.
const GUEST_COOK_CAP = 300
// ---- Paywall: free-plan cook counting (3 fresh cooks per calendar month) ----
// Server-authoritative via the service key. Every failure fails OPEN (the cook
// is allowed): billing must never be able to break dinner.
const FREE_COOKS_PER_MONTH = 3

let cooksDb = null
function cooksClient() {
  const key = serviceRoleKey()
  if (!process.env.SUPABASE_URL || !key) return null
  if (!cooksDb) {
    cooksDb = createSupabaseClient(process.env.SUPABASE_URL, key, { auth: { persistSession: false } })
  }
  return cooksDb
}

function monthStartISO() {
  const now = new Date()
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString()
}

async function monthlyCookCount(userId, guestId) {
  const db = cooksClient()
  if (!db || (!userId && !guestId)) return null
  try {
    let q = db.from('cooks').select('id', { count: 'exact', head: true }).gte('started_at', monthStartISO())
    q = userId ? q.eq('user_id', userId) : q.eq('guest_id', guestId)
    const { count, error } = await q
    if (error) return null
    return typeof count === 'number' ? count : null
  } catch {
    return null
  }
}

// Only look for a courtesy cook when the standard monthly allowance is full.
// Opening a session previews the credit. First speech claims it atomically.
async function tryBonusCook(userId, cookId = null) {
  if (!userId) return false
  const db = cooksClient()
  if (!db) return false
  try {
    const { data, error } = await db.rpc('try_bonus_cook', {
      p_user_id: userId, p_cook_id: cookId, p_base_limit: FREE_COOKS_PER_MONTH,
    })
    if (error) throw error
    return data === true
  } catch {
    // A missing migration or unavailable RPC never grants extra sessions.
    console.warn('[cook] bonus check unavailable')
    return false
  }
}

// A new connection within this window of the same person's last counted cook is
// the SAME cook (a dropped first handshake, an app relaunch, a quick restart),
// never a second one. 19 of 80 cook starts (Oct 30 2026) came within 3 minutes
// of the previous one: free users were losing 2 of their 3 cooks to one hiccup.
const SAME_COOK_WINDOW_MS = 10 * 60 * 1000

// Every cook has its own id: the primary key of its `cooks` row, and also the
// `cook_sessions.cook_id` of the person cooking. The id is saved when the cook
// starts; the `cooks` row is written only when the user first speaks. So "was
// this cook counted?" is a fact we can look up on any connection, and the
// primary key makes counting the same cook twice impossible.
//
// Lookups return the row, null when there is none, undefined when we could not
// tell (database trouble).
const toCook = (row) => (row ? { id: row.id, startedAt: new Date(row.started_at).getTime() } : null)

async function findCook(cookId, userId) {
  const db = cooksClient()
  if (!db || !cookId || !userId) return undefined
  try {
    const { data, error } = await db.from('cooks').select('id, started_at')
      .eq('id', cookId).eq('user_id', userId).limit(1)
    if (error || !Array.isArray(data)) return undefined
    return toCook(data[0])
  } catch {
    return undefined
  }
}

async function loadCookId(userId) {
  const db = cooksClient()
  if (!db || !userId) return null
  try {
    const { data, error } = await db.from('cook_sessions').select('cook_id').eq('user_id', userId).limit(1)
    if (error || !Array.isArray(data)) return null
    return data[0]?.cook_id || null
  } catch {
    return null
  }
}

// Touches only cook_id: the saved conversation and its timestamp are untouched.
async function saveCookId(userId, cookId) {
  const db = cooksClient()
  if (!db || !userId) return
  try {
    const { error } = await db.from('cook_sessions').upsert({ user_id: userId, cook_id: cookId }, { onConflict: 'user_id' })
    if (error) console.error('[cook] saving the cook id failed:', error.message)
  } catch (err) {
    console.error('[cook] saving the cook id failed:', err.message)
  }
}

// ---- Free-plan cook time limit ----
// Free users get FREE_COOK_MAX_MINUTES per cook, with a spoken warning at
// FREE_COOK_WARN_MINUTES. Plus users and verified test sessions are never
// limited. The clock belongs to the COOK (it starts when the cook is charged),
// so reconnecting or resuming never resets it.
const FREE_COOK_MAX_MINUTES = 25
const FREE_COOK_WARN_MINUTES = 20
const FREE_COOK_WARNING_TEXT = 'You have about 5 minutes left on your free cook.'
const FREE_COOK_FINAL_TEXT =
  "You've reached the free cook time limit. Please check your stove. Upgrade to ShareChef Plus for unlimited cooking time."
let cookMinuteMs = 60 * 1000 // one minute; shrunk only by tests
// Cooks whose final message was already delivered: person -> cook start (ms).
// A reconnect to one of these gets the upgrade screen, not a second message.
const timeLimitedCooks = new Map()
const cookPersonKey = (userId, guestId) => (userId ? `u:${userId}` : `g:${guestId}`)

function limitSpeechInstruction(kind, language) {
  const text = kind === 'final' ? FREE_COOK_FINAL_TEXT : FREE_COOK_WARNING_TEXT
  const translate = language === 'English' ? '' : ` Translate it naturally into ${language}.`
  return `Say this to the user now, in ${language}, warmly and naturally: "${text}"${translate} Say only that, nothing else.`
}

// This person's most recent counted cook (see findCook for the return values).
async function lastCook(userId, guestId) {
  const db = cooksClient()
  if (!db || (!userId && !guestId)) return undefined
  try {
    let q = db.from('cooks').select('id, started_at').order('started_at', { ascending: false }).limit(1)
    q = userId ? q.eq('user_id', userId) : q.eq('guest_id', guestId)
    const { data, error } = await q
    if (error || !Array.isArray(data)) return undefined
    return toCook(data[0])
  } catch {
    return undefined
  }
}

// True when this cook is on record (written now, or already there).
async function recordCook(cookId, userId, guestId) {
  const db = cooksClient()
  if (!db || (!userId && !guestId)) return false
  try {
    const { error } = await db.from('cooks').insert(userId ? { id: cookId, user_id: userId } : { id: cookId, guest_id: guestId })
    if (!error || String(error.code) === '23505') return true
    console.error('[cook] counting failed:', error.message)
    return false
  } catch (err) {
    console.error('[cook] counting failed:', err.message)
    return false
  }
}

// One-shot startup self-check. The 1.6.2 Plus release shipped code that reads
// profiles.plan and writes to `cooks` before the migration had been applied, and
// nothing said so: every cook silently failed open, the paywall became
// unreachable, and a purchase had nowhere to be recorded. Cheap to check once,
// impossible to miss in the logs, and zero cost per request.
let plusSchemaOk = null // null = not checked yet
async function checkPlusSchema() {
  const db = cooksClient()
  if (!db) {
    plusSchemaOk = false
    console.warn('[plus] NO SERVICE KEY — free-cook counting is disabled and every cook will be allowed. The paywall cannot appear.')
    return
  }
  const planCol = await db.from('profiles').select('plan').limit(1)
  const cooksTable = await db.from('cooks').select('id', { head: true, count: 'exact' }).limit(1)
  const missing = []
  if (planCol.error) missing.push(`profiles.plan (${planCol.error.message})`)
  if (cooksTable.error) missing.push(`cooks table (${cooksTable.error.message})`)
  plusSchemaOk = missing.length === 0
  if (!plusSchemaOk) {
    console.warn(`[plus] SCHEMA MISSING — run supabase/migrations/20260914_plans_and_cooks.sql. Missing: ${missing.join('; ')}`)
  } else {
    console.log('[plus] schema OK (profiles.plan + cooks)')
  }
}

// ---- ShareChef Plus: RevenueCat is the receipt checker, profiles.plan is the gate ----
// The public SDK key can read one subscriber's own record, nothing else. No secret
// key is stored on the server. Any failure leaves the stored plan untouched.
const RC_PUBLIC_KEY = process.env.REVENUECAT_PUBLIC_KEY || 'appl_GyazTyXgyVjKUwepwiTFyMXEIVp'
const PLUS_PRODUCT_ID = 'com.sharechef.app.plus.monthly'

async function revenueCatPlan(userId) {
  const res = await fetch(`https://api.revenuecat.com/v1/subscribers/${encodeURIComponent(userId)}`, {
    headers: { Authorization: `Bearer ${RC_PUBLIC_KEY}`, 'X-Platform': 'ios' },
  })
  if (!res.ok) throw new Error(`revenuecat ${res.status}`)
  const body = await res.json()
  const sub = body && body.subscriber ? body.subscriber : {}
  const now = Date.now()
  const active = (obj) => obj && obj.expires_date && Date.parse(obj.expires_date) > now
  const ents = sub.entitlements || {}
  if (Object.values(ents).some(active)) return 'plus'
  const subs = sub.subscriptions || {}
  if (active(subs[PLUS_PRODUCT_ID])) return 'plus'
  return 'free'
}

// Writes profiles.plan and reports whether the write actually landed.
//
// UPSERT, never UPDATE: a user with no profiles row yet (signup insert failed,
// account predates the row, confirmation happened on another device) would have
// their paid plan written to ZERO rows, with no error, and stay stuck behind
// the paywall they just paid to remove.
//
// Two writers, in order: the service key when one is configured, otherwise the
// user's own token (RLS policy profiles_update_own covers their own row). The
// plan is recorded either way, so a missing service key cannot silently swallow
// a purchase.
// In-process dependency seams for offline tests (same pattern as the deletion
// verifier above). Unreachable over HTTP; no production env var activates them.
let plusUserVerifier = (token) => verifyUser(token)
let plusRevenueCatPlan = (userId) => revenueCatPlan(userId)
let planWriter = null

async function storePlan(userId, plan, token) {
  if (planWriter) return planWriter(userId, plan, token)
  const service = cooksClient()
  if (service) {
    const { error } = await service.from('profiles').upsert({ id: userId, plan }, { onConflict: 'id' })
    if (!error) return true
    console.error('[plus] service-key plan write failed:', error.message)
  }
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY || !token) return false
  try {
    const client = createSupabaseClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      auth: { persistSession: false },
      global: { headers: { Authorization: `Bearer ${token}` } },
    })
    const { error } = await client.from('profiles').upsert({ id: userId, plan }, { onConflict: 'id' })
    if (error) {
      console.error('[plus] user-token plan write failed:', error.message)
      return false
    }
    return true
  } catch (err) {
    console.error('[plus] plan write threw:', err.message)
    return false
  }
}

// ── Profile row on sign-in ───────────────────────────────────────────────────
// Dec 25 2026: 6 of 13 new users had an auth user but no profiles row. The app
// inserted the row itself, once, and nothing ever tried again when that insert
// never committed. Now the server creates the row on any signed-in request.
// Insert only (ON CONFLICT DO NOTHING): an existing row, with its diet and
// allergy settings and its plan, is never changed. No other table is touched,
// so the free-cook count is not affected.
const knownProfiles = new Set() // user ids confirmed to have a row (per process)
let profileUserVerifier = (token) => verifyUser(token) // seam for offline tests

function cleanDiet(raw) {
  const d = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const allergies = Array.isArray(d.allergies)
    ? d.allergies
      .filter((a) => typeof a === 'string')
      .map((a) => a.trim().slice(0, 60))
      .filter(Boolean)
      .slice(0, 20)
    : []
  return {
    gluten_free: d.glutenFree === true,
    dairy_free: d.dairyFree === true,
    kosher: d.kosher === true,
    celiac: d.celiac === true,
    allergies,
  }
}

// Resolves to { ok, created }. Never throws.
async function ensureProfileRow(userId, token, diet) {
  if (!userId) return { ok: false, created: false }
  if (knownProfiles.has(userId)) return { ok: true, created: false }
  try {
    const client = userWriteClient(token)
    if (!client) return { ok: false, created: false }
    const { data, error } = await client
      .from('profiles')
      .upsert({ id: userId, ...cleanDiet(diet) }, { onConflict: 'id', ignoreDuplicates: true })
      .select('id')
    if (error) {
      console.error(`[profile] ensure failed for ${userId}:`, error.message)
      return { ok: false, created: false }
    }
    knownProfiles.add(userId)
    const created = Array.isArray(data) && data.length > 0
    if (created) console.log(`[profile] created for ${userId}`)
    return { ok: true, created }
  } catch (err) {
    console.error(`[profile] ensure threw for ${userId}:`, err.message)
    return { ok: false, created: false }
  }
}

// POST /api/profile/ensure  (Authorization: Bearer <supabase access token>)
// Body: { diet?: { glutenFree, dairyFree, kosher, celiac, allergies } } from signup.
// The app waits for { ok: true } before it shows the fridge.
app.post('/api/profile/ensure', express.json({ limit: '4kb' }), async (req, res) => {
  const auth = req.headers.authorization || ''
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : null
  const user = token ? await profileUserVerifier(token) : null
  if (!user) return res.status(401).json({ ok: false, error: 'sign in required' })
  const r = await ensureProfileRow(user.id, token, req.body?.diet)
  if (!r.ok) return res.status(503).json({ ok: false, error: 'profile store unavailable' })
  return res.json({ ok: true, created: r.created })
})

// POST /api/plus/sync  (Authorization: Bearer <supabase access token>)
// Re-checks RevenueCat for the signed-in user and writes profiles.plan.
// Only ever reports a plan it actually STORED — the client treats this answer
// as proof the gate will honour the purchase, so reporting an unstored 'plus'
// would send a paying customer straight back to the paywall.
app.post('/api/plus/sync', async (req, res) => {
  const auth = req.headers.authorization || ''
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : null
  const user = await plusUserVerifier(token)
  if (!user) return res.status(401).json({ error: 'unauthorized' })
  await ensureProfileRow(user.id, token)
  let plan
  try {
    plan = await plusRevenueCatPlan(user.id)
  } catch (err) {
    console.error('[plus] revenuecat lookup failed:', err.message)
    return res.status(502).json({ error: 'billing lookup failed' })
  }
  if (!(await storePlan(user.id, plan, token))) {
    console.error(`[plus] ${user.id} -> ${plan} NOT STORED`)
    return res.status(503).json({ error: 'plan store unavailable' })
  }
  console.log(`[plus] ${user.id} -> ${plan}`)
  return res.json({ plan })
})

const guestCookState = new Map() // guestId -> { lines, language, updatedAt }

function loadGuestCookState(guestId) {
  if (!guestId) return null
  const entry = guestCookState.get(guestId)
  if (!entry) return null
  if (Date.now() - entry.updatedAt > RESUME_WINDOW_MS) {
    guestCookState.delete(guestId)
    return null
  }
  if (!Array.isArray(entry.lines) || entry.lines.length === 0) return null
  return { lines: entry.lines, updated_at: new Date(entry.updatedAt).toISOString(), language: entry.language || null }
}

function saveGuestCookState(guestId, lines, language) {
  if (!guestId || lines.length === 0) return
  if (!guestCookState.has(guestId) && guestCookState.size >= GUEST_COOK_CAP) {
    const oldest = [...guestCookState.entries()].sort((a, b) => a[1].updatedAt - b[1].updatedAt)[0]
    if (oldest) guestCookState.delete(oldest[0])
  }
  guestCookState.set(guestId, { lines, updatedAt: Date.now(), language: language || null })
}

function clearGuestCookState(guestId) {
  if (!guestId) return
  guestCookState.delete(guestId)
}

function resumeInstruction(cookState) {
  if (!cookState) return ''
  const convo = cookState.lines
    .map((l) => `${l.who === 'user' ? 'User' : 'You'}: ${l.text}`)
    .join('\n')
  return `\n\nEarlier today you were already cooking with this user, then the conversation was interrupted. The last things said were:\n${convo}\n\nInstead of any other opening, begin by warmly picking up where you left off — in one short sentence remind them exactly where you were (the dish and the step), then continue guiding from there. If that earlier conversation clearly shows the dish was finished, ignore it and instead say, in the session language, a line with exactly this meaning: "Welcome back! What ingredients are we working with today?" Never reintroduce yourself, never say your own name, and never say hello as if meeting them — you are mid-conversation with someone you know. Speak in the session language given above, even if that earlier conversation happened in a different language — and if the user now speaks a different language in full clear sentences, follow the user. Say the welcome-back line in the session language too.`
}

// A reconnect happened (client-confirmed a real conversation was already under
// way), but there is no cookState to resume — expired, never saved in time, or
// this server restarted. Never let Micheli claim a dish, ingredient, or step
// that isn't backed by real state above; ask instead of inventing one.
function droppedReconnectInstruction(lang) {
  return `\n\nThe connection just dropped and reconnected, but you have no record of what was being cooked before — do not guess, invent, or name any dish, ingredient, or step. In one short sentence in ${lang}, acknowledge you lost the connection and ask what they were cooking, or what they have to cook with. Never reintroduce yourself or say your own name — they already know you, you just don't have this cook's details.`
}

// ── Long-term memory ─────────────────────────────────────────────────────────
// After each meaningful voice session, the transcript is distilled into a short
// rolling summary per user (micheli_memory, own token, RLS). Next session, the
// summary is folded into Micheli's instructions so she remembers them over time.
async function loadMemory(token) {
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY || !token) return null
  try {
    const { data, error } = await tokenClient(token)
      .from('micheli_memory')
      .select('summary')
      .maybeSingle()
    if (error || !data || !data.summary || !data.summary.trim()) return null
    return data.summary.trim()
  } catch (err) {
    console.error('[memory] load failed:', err.message)
    return null
  }
}

function memoryInstruction(summary) {
  if (!summary) return ''
  return `\n\nWhat you remember about this user from cooking together before: ${summary} Use it the way a good friend would — naturally, and only when relevant. Never recite it, and never mention "memory," "notes," or stored information. What you remember is strictly the past — never treat a remembered dish, ingredient, or plan as tonight's cooking. Today's ingredients are only the ones the user names in this conversation; if they have not named any yet, ask what they have. If anything in it conflicts with the dietary rules above, the dietary rules always win. Never address the user by any name unless they clearly introduced themselves by that name — a wrong name is far worse than no name, so when in doubt use no name at all. If this memory mentions a language the user speaks or cooks in, ignore it completely — memory never decides language.`
}

async function summarizeAndSaveMemory(token, userId, oldSummary, lines) {
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY || !token || !userId) return
  if (!Array.isArray(lines) || lines.length < 4) return // too little happened to remember
  try {
    const convo = lines
      .map((l) => `${l.who === 'user' ? 'User' : 'Micheli'}: ${l.text}`)
      .join('\n')
    const completion = await openai.chat.completions.create({
      model: 'gpt-4o',
      messages: [
        {
          role: 'system',
          content:
            "You maintain the private memory of Micheli, a personal chef AI, about one specific user. Merge the existing memory with today's cooking conversation into ONE updated memory. Under 120 words, plain prose, third person. Refer to them ONLY as \"the user\" — NEVER invent, guess, or infer a name. Record a name ONLY if the user clearly and explicitly introduced themselves (\"my name is...\" / \"I'm <name>\"); the conversation comes from speech recognition and often garbles words, so when in any doubt, record no name — and if the existing memory contains a name today's conversation doesn't support, drop it. Keep durable facts: who they cook for, tastes and dislikes, skill level, kitchen equipment, dishes cooked together and how they turned out, and open threads (things they want to try). Drop small talk, step-by-step details, and anything one-off. Never record which language the user speaks or cooks in — language is a live setting, not a memory; if the existing memory mentions a language, drop that mention. If the existing memory says something today's conversation contradicts, prefer today's.",
        },
        {
          role: 'user',
          content: `Existing memory:\n${oldSummary || '(none)'}\n\nToday's conversation:\n${convo}`,
        },
      ],
    })
    const summary = completion.choices[0]?.message?.content?.trim()
    if (!summary) return
    await writeMemory(token, userId, summary)
  } catch (err) {
    console.error('[memory] update failed:', err.message)
  }
}

async function writeMemory(token, userId, summary) {
  const client = userId ? userWriteClient(token) : null
  if (!client) return
  const { error } = await client.from('micheli_memory').upsert({
    user_id: userId,
    summary: summary.slice(0, 1500),
    updated_at: new Date().toISOString(),
  })
  if (error) { console.error('[memory] update failed:', error.message); return }
  console.log(`[memory] updated for user ${userId}`)
}

// ── Recipe generation ────────────────────────────────────────────────────────
// Same output shape for typed and voice recipes (maps to the `recipes` table).
function normalizeRecipe(raw) {
  const toInt = (v) => {
    const n = parseInt(v, 10)
    return Number.isFinite(n) ? n : null
  }
  return {
    title: String(raw.title || 'A simple dish'),
    description: String(raw.description || ''),
    ingredients: Array.isArray(raw.ingredients) ? raw.ingredients.map(String) : [],
    steps: Array.isArray(raw.steps) ? raw.steps.map(String) : [],
    cook_time_minutes: toInt(raw.cook_time_minutes),
    servings: toInt(raw.servings),
    tags: Array.isArray(raw.tags) ? raw.tags.map(String).slice(0, 5) : [],
    tip: String(raw.tip || ''),
    nutrition: String(raw.nutrition || ''),
  }
}

app.post('/api/recipe/generate', async (req, res) => {
  const { ingredients, language } = req.body || {}
  if (!Array.isArray(ingredients) || ingredients.length === 0) {
    return res.status(400).json({ error: 'ingredients array required' })
  }
  if (!process.env.OPENAI_API_KEY) {
    return res.status(503).json({ error: 'OPENAI_API_KEY not configured' })
  }
  const lang = typeof language === 'string' && language.trim() ? language.trim() : 'English'

  // Optional signed-in context: apply the user's dietary rules if a valid token came along.
  let profileRules = ''
  const authHeader = req.headers.authorization || ''
  const userToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null
  if (userToken) {
    const reqUser = await verifyUser(userToken)
    if (reqUser) {
      await ensureProfileRow(reqUser.id, userToken)
      profileRules = dietaryRules(await loadProfile(userToken))
    }
  }

  try {
    const completion = await openai.chat.completions.create({
      model: 'gpt-4o',
      response_format: { type: 'json_object' },
      messages: [
        {
          role: 'system',
          content: `You are Micheli, a warm professional chef. Create ONE realistic recipe using ONLY the provided ingredients (you may assume basic staples: salt, pepper, oil, water). Never require buying additional main ingredients. Write everything in ${lang}.${profileRules}
Return STRICT JSON in exactly this shape:
{
  "title": "string",
  "description": "one warm inviting sentence",
  "ingredients": ["item with a rough quantity"],
  "steps": ["full sentence step, no numbering"],
  "cook_time_minutes": 25,
  "servings": 2,
  "tags": ["short", "lowercase", "tags"],
  "tip": "one concise helpful sentence",
  "nutrition": "per-serving estimate, e.g. ~520 kcal · 24g protein · 18g fat · 61g carbs"
}`,
        },
        { role: 'user', content: `Ingredients: ${ingredients.join(', ')}` },
      ],
    })

    res.json(normalizeRecipe(JSON.parse(completion.choices[0].message.content || '{}')))
  } catch (err) {
    console.error('[recipe] error:', err.message)
    res.status(err.status || 500).json({ error: err.message })
  }
})

// ── Recipe from a voice cook ─────────────────────────────────────────────────
// When the user ends a voice cook, the app sends the conversation it heard and
// gets back the dish as a recipe, ready to save like a typed one. The app's
// copy is used, not the server's: the server's transcript lives on one socket
// and starts over on every reconnect, while the app keeps the whole cook.
const COOK_MAX_LINES = 300
const COOK_MAX_LINE_CHARS = 2000
const COOK_MAX_TOTAL_CHARS = 60_000

// Returns { lines } or { error }. Only well-formed, bounded input reaches OpenAI.
function validateCookLines(input) {
  if (!Array.isArray(input) || input.length === 0) return { error: 'lines array required' }
  if (input.length > COOK_MAX_LINES) return { error: 'too many lines' }
  const lines = []
  let total = 0
  for (const l of input) {
    if (!l || (l.role !== 'user' && l.role !== 'chef') || typeof l.text !== 'string') return { error: 'bad line' }
    const text = l.text.trim().slice(0, COOK_MAX_LINE_CHARS)
    if (!text) continue
    total += text.length
    if (total > COOK_MAX_TOTAL_CHARS) return { error: 'conversation too long' }
    lines.push({ role: l.role, text })
  }
  if (!lines.some((l) => l.role === 'user') || !lines.some((l) => l.role === 'chef')) {
    return { error: 'conversation needs both sides' }
  }
  return { lines }
}

const cookRecipeBuckets = new Map() // userId → { hourStart, count } (per-process, best-effort)
function cookRecipeRateLimited(userId) {
  const now = Date.now()
  let b = cookRecipeBuckets.get(userId)
  if (!b || now - b.hourStart > 3600_000) { b = { hourStart: now, count: 0 }; cookRecipeBuckets.set(userId, b) }
  b.count++
  if (cookRecipeBuckets.size > 5000) cookRecipeBuckets.clear() // memory ceiling
  return b.count > 20
}

let cookUserVerifier = verifyUser // seam for offline tests

app.post('/api/recipe/from-cook', async (req, res) => {
  // Voice cooks are signed-in only, so this is too: no anonymous OpenAI spend.
  const authHeader = req.headers.authorization || ''
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null
  const reqUser = token ? await cookUserVerifier(token) : null
  if (!reqUser) return res.status(401).json({ error: 'sign in required' })
  await ensureProfileRow(reqUser.id, token)
  const { lines, error } = validateCookLines(req.body?.lines)
  if (error) return res.status(400).json({ error })
  if (cookRecipeRateLimited(reqUser.id)) return res.status(429).json({ error: 'rate limited' })
  if (!process.env.OPENAI_API_KEY) return res.status(503).json({ error: 'OPENAI_API_KEY not configured' })
  const language = typeof req.body?.language === 'string' && req.body.language.trim()
    ? req.body.language.trim().slice(0, 40) : 'English'

  try {
    const convo = lines.map((l) => `${l.role === 'user' ? 'User' : 'Micheli'}: ${l.text}`).join('\n')
    const completion = await openai.chat.completions.create({
      model: 'gpt-4o',
      response_format: { type: 'json_object' },
      messages: [
        {
          role: 'system',
          content: `You turn a hands-free cooking conversation between a user and Micheli, their AI chef, into the recipe they cooked together. The conversation comes from speech recognition, so expect garbled words. Write up ONLY the dish the conversation actually decided on and cooked or walked through. Use the ingredients and steps from the conversation in the order Micheli gave them. Never add a main ingredient that was not mentioned. Give a rough quantity for each ingredient, using the one said in the conversation when there was one. If the conversation never settled on one specific dish with steps, return {"dish": null} and nothing else. Write everything in the language the conversation was held in; if unclear, use ${language}.
Return STRICT JSON in exactly this shape:
{
  "dish": true,
  "title": "string",
  "description": "one warm inviting sentence",
  "ingredients": ["item with a rough quantity"],
  "steps": ["full sentence step, no numbering"],
  "cook_time_minutes": 25,
  "servings": 2,
  "tags": ["short", "lowercase", "tags"],
  "tip": "one concise helpful sentence from the cook, or empty",
  "nutrition": "per-serving estimate, e.g. ~520 kcal · 24g protein · 18g fat · 61g carbs"
}`,
        },
        { role: 'user', content: convo },
      ],
    })
    const raw = JSON.parse(completion.choices[0].message.content || '{}')
    const recipe = raw && raw.dish ? normalizeRecipe(raw) : null
    // A dish without steps is not a recipe worth saving.
    res.json({ recipe: recipe && recipe.steps.length > 0 && recipe.ingredients.length > 0 ? recipe : null })
  } catch (err) {
    console.error('[recipe/from-cook] error:', err.message)
    res.status(err.status || 500).json({ error: 'could not write up this cook' })
  }
})

app.get('/health', (_req, res) =>
  // cookCounting reports whether the free-plan gate can actually run. Counting
  // the `cooks` table needs the service key; without it every cook fails open,
  // nobody ever reaches the limit, and the paywall is unreachable — which looks
  // to App Review exactly like a missing in-app purchase. Boolean only, same as
  // apiKey above: no secret is exposed.
  res.json({
    status: 'ok',
    model: REALTIME_MODEL,
    voice: REALTIME_VOICE,
    apiKey: Boolean(process.env.OPENAI_API_KEY),
    cookCounting: Boolean(cooksClient()),
    plusSchema: plusSchemaOk, // null until the startup check has finished
  })
)

// ── Temporary QA text chat: Micheli in text mode ─────────────────────────────
// Protected by TEST_CHAT_TOKEN (set only in Railway Variables). If the variable
// is not set, this endpoint is disabled entirely. Remove this block when QA ends.
const qaSessions = new Map()
let qaMessagesToday = 0
let qaCountDay = ''

app.post('/api/test/chat', async (req, res) => {
  const secret = process.env.TEST_CHAT_TOKEN
  if (!secret) return res.status(403).json({ error: 'QA chat disabled' })
  const auth = req.headers.authorization || ''
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : (req.body?.token || '')
  if (token !== secret) return res.status(401).json({ error: 'invalid token' })

  const { session_id, message } = req.body || {}
  if (!session_id || typeof message !== 'string' || !message.trim()) {
    return res.status(400).json({ error: 'session_id and message required' })
  }

  const day = new Date().toISOString().slice(0, 10)
  if (day !== qaCountDay) { qaCountDay = day; qaMessagesToday = 0 }
  if (qaMessagesToday >= 400) return res.status(429).json({ error: 'daily test limit reached' })
  qaMessagesToday++

  if (!qaSessions.has(session_id)) {
    if (qaSessions.size >= 60) {
      const oldest = [...qaSessions.entries()].sort((a, b) => a[1].last - b[1].last)[0]
      if (oldest) qaSessions.delete(oldest[0])
    }
    qaSessions.set(session_id, { messages: [], last: Date.now() })
  }
  const sess = qaSessions.get(session_id)
  sess.last = Date.now()
  sess.messages.push({ role: 'user', content: message.trim().slice(0, 2000) })
  if (sess.messages.length > 40) sess.messages.splice(0, sess.messages.length - 40)

  try {
    const completion = await openai.chat.completions.create({
      model: 'gpt-4o',
      messages: [
        {
          role: 'system',
          content:
            MICHELI_PROMPT +
            '\n\nNote: this is a text conversation for testing. Reply in plain text with the same warm spoken style, two to four sentences.',
        },
        ...sess.messages,
      ],
    })
    const reply = completion.choices[0]?.message?.content?.trim() || ''
    sess.messages.push({ role: 'assistant', content: reply })
    res.json({ reply, session_id, turns: sess.messages.length })
  } catch (err) {
    console.error('[qa-chat] error:', err.message)
    res.status(err.status || 500).json({ error: err.message })
  }
})

// ── Supabase auth verification (server-side) ─────────────────────────────────
// Uses the anon key only — it can verify a user's JWT but grants no admin power;
// all data access stays behind Row Level Security. No service-role key on this server.
const SUPABASE_URL = process.env.SUPABASE_URL
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY
const supabaseAuth =
  SUPABASE_URL && SUPABASE_ANON_KEY
    ? createSupabaseClient(SUPABASE_URL, SUPABASE_ANON_KEY, { auth: { persistSession: false } })
    : null
if (!supabaseAuth) {
  console.warn('[auth] SUPABASE_URL / SUPABASE_ANON_KEY not set — voice sessions will all run as guest.')
}

async function verifyUser(token) {
  if (!supabaseAuth || !token) return null
  try {
    const { data, error } = await supabaseAuth.auth.getUser(token)
    if (error || !data?.user) return null
    return { id: data.user.id, email: data.user.email ?? null }
  } catch (err) {
    console.error('[auth] verify failed:', err.message)
    return null
  }
}

// Reads the user's own profiles row using THEIR token, so Row Level Security
// applies exactly as it does in the app. Returns null on any failure.
async function loadProfile(token) {
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY || !token) return null
  try {
    const client = createSupabaseClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      auth: { persistSession: false },
      global: { headers: { Authorization: `Bearer ${token}` } },
    })
    // select('*'), NOT an explicit column list. A named column that does not
    // exist yet makes PostgREST reject the WHOLE query (42703), so shipping code
    // that names a column ahead of its migration silently takes the entire
    // profile down with it — and with it the celiac/kosher/allergy rules that
    // keep Micheli's food safe. That happened with `plan` in 1.6.2. With '*'
    // a not-yet-migrated column simply arrives undefined, and every rule that
    // does exist keeps working.
    const { data, error } = await client
      .from('profiles')
      .select('*')
      .maybeSingle()
    if (error || !data) {
      if (error) console.error('[profile] query rejected:', error.message)
      return null
    }
    return data
  } catch (err) {
    console.error('[profile] load failed:', err.message)
    return null
  }
}

// Turns a profiles row into hard dietary rules appended to Micheli's prompt.
// Returns '' when the user has no restrictions set.
function dietaryRules(profile) {
  if (!profile) return ''
  const rules = []
  if (profile.kosher) {
    rules.push(
      'The user keeps kosher. Never combine meat or poultry with any dairy (milk, butter, cream, cheese, yogurt) in the same dish or suggestion. Never suggest pork, shellfish, or any non-kosher ingredient. If they have both meat and dairy on hand, cook with one and leave the other out entirely.'
    )
  }
  if (profile.celiac) {
    rules.push(
      'The user has celiac disease. Strictly exclude wheat, barley, rye, and anything containing gluten — including hidden sources like regular soy sauce, regular flour, breadcrumbs, and most pasta. When a staple commonly contains gluten, say so and offer the safe alternative.'
    )
  } else if (profile.gluten_free) {
    rules.push(
      'The user eats gluten-free. Exclude wheat, barley, rye, and gluten-containing ingredients, including hidden sources like regular soy sauce and breadcrumbs.'
    )
  }
  if (profile.dairy_free) {
    rules.push(
      'The user does not eat dairy. Exclude milk, butter, cream, cheese, yogurt, and all dairy-derived ingredients.'
    )
  }
  const allergies = Array.isArray(profile.allergies) ? profile.allergies.filter(Boolean) : []
  if (allergies.length > 0) {
    rules.push(
      `The user is allergic to: ${allergies.join(', ')}. Treat every allergy as severe — never include these ingredients or anything derived from them, and warn if a suggested staple might contain them.`
    )
  }
  if (rules.length === 0) return ''
  return (
    '\n\nDietary rules for this user — these are absolute and unbreakable, more important than any other instruction about food: ' +
    rules.join(' ') +
    ' You already know these preferences, so never ask the user about them — just quietly cook within them.'
  )
}

// ── Micheli Cares (parent check-ins) ─────────────────────────────────────────
// Links and push addresses are read with the service role: the teen's session
// must reach the PARENT's rows, which RLS rightly hides from the teen.
// Before the migration runs, the tables are missing and every lookup quietly
// returns nothing, so the feature stays off and nothing else is affected.
let caresTablesMissingLogged = false
function caresTableMissing(error) {
  const missing = /does not exist|schema cache|PGRST205|42P01/i.test(`${error?.code || ''} ${error?.message || ''}`)
  if (missing && !caresTablesMissingLogged) {
    caresTablesMissingLogged = true
    console.warn('[cares] Micheli Cares tables not found yet (migration not run); feature off.')
  }
  return missing
}
async function loadCaresParents(teenId) {
  const db = adminClient()
  if (!db || !teenId) return []
  const { data, error } = await db.from('cares_links').select('parent_id, teen_name').eq('teen_id', teenId)
  if (error) {
    if (!caresTableMissing(error)) console.error('[cares] links lookup failed:', error.message)
    return []
  }
  return (data || []).map((r) => ({ parentId: r.parent_id, teenName: r.teen_name }))
}
async function loadCaresTokens(parentIds) {
  const db = adminClient()
  if (!db || !parentIds || parentIds.length === 0) return []
  const { data, error } = await db.from('cares_push_tokens').select('user_id, token').in('user_id', parentIds)
  if (error) {
    if (caresTableMissing(error)) return []
    throw new Error(error.message)
  }
  return (data || []).map((r) => ({ userId: r.user_id, token: r.token }))
}
const apnsConfig = apnsConfigFromEnv(process.env)
if (!apnsConfig) console.warn('[cares] APNS_KEY_ID / APNS_TEAM_ID / APNS_KEY_P8 not set; Micheli Cares check-ins will not send.')
else {
  const keyProblem = p8Problem(apnsConfig.keyP8)
  if (keyProblem) console.error(`[cares] ${keyProblem}`)
  else console.log('[cares] Apple push key loaded; check-ins can send.')
}
const cares = createCares({
  loadParents: (teenId) => voiceDeps.loadCaresParents(teenId),
  loadTokens: (parentIds) => loadCaresTokens(parentIds),
  send: apnsConfig ? createApnsSender(apnsConfig) : null,
})

// ── OpenAI Realtime WebSocket proxy ──────────────────────────────────────────
const wss = new WebSocketServer({ server, path: '/ws/realtime' })

// Everything the voice session reads from or writes to the outside world, in
// one place, so tests can run a real session against a fake OpenAI and a fake
// cooks table (see tests/cook-charge.test.mjs). Production never changes these.
const voiceDeps = {
  verifyUser: (token) => verifyUser(token),
  ensureProfile: (userId, token) => ensureProfileRow(userId, token),
  loadProfile: (token) => loadProfile(token),
  loadCookState: (token) => loadCookState(token),
  loadMemory: (token) => loadMemory(token),
  findCook: (cookId, userId) => findCook(cookId, userId),
  lastCook: (userId, guestId) => lastCook(userId, guestId),
  loadCookId: (userId) => loadCookId(userId),
  saveCookId: (userId, cookId) => saveCookId(userId, cookId),
  tryBonusCook,
  monthlyCookCount: (userId, guestId) => monthlyCookCount(userId, guestId),
  recordCook: (cookId, userId, guestId) => recordCook(cookId, userId, guestId),
  realtimeUrl: (model) => realtimeUrlFor(model),
  loadCaresParents: (teenId) => loadCaresParents(teenId),
}
const defaultVoiceDeps = { ...voiceDeps }

// Counts one cook, exactly once. Runs only after the user has actually spoken
// with Micheli (see the gate in the auth handler). Serialized per person so two
// sessions that open together cannot both pass the checks and count twice.
// The monthly limit is checked again here, because a session can be opened
// while a cook is still available and first used after it is gone.
// Resolves to { outcome: 'counted' | 'same' | 'limit' | 'failed', cook?, used? }.
const cookChargeChains = new Map()
function chargeCook({ cookId, userId, guestId, limited }) {
  const key = cookPersonKey(userId, guestId)
  const prev = cookChargeChains.get(key) || Promise.resolve()
  const next = prev.then(async () => {
    const own = await voiceDeps.findCook(cookId, userId)
    if (own) return { outcome: 'same', cook: own }
    const last = await voiceDeps.lastCook(userId, guestId)
    if (last && Date.now() - last.startedAt < SAME_COOK_WINDOW_MS) return { outcome: 'same', cook: last }
    if (limited && own === null) {
      const used = await voiceDeps.monthlyCookCount(userId, guestId)
      if (used !== null && used >= FREE_COOKS_PER_MONTH) {
        if (used === FREE_COOKS_PER_MONTH && userId && await voiceDeps.tryBonusCook(userId, cookId)) {
          return { outcome: 'counted' } // RPC already inserted this cook.
        }
        return { outcome: 'limit', used }
      }
    }
    return { outcome: (await voiceDeps.recordCook(cookId, userId, guestId)) ? 'counted' : 'failed' }
  }).catch(() => ({ outcome: 'failed' })) // counting must never break dinner
  cookChargeChains.set(key, next)
  next.finally(() => { if (cookChargeChains.get(key) === next) cookChargeChains.delete(key) })
  return next
}

wss.on('connection', (browserWs, req) => {
  console.log(`[WS] Browser connected from ${req.socket.remoteAddress}`)

  if (!process.env.OPENAI_API_KEY) {
    browserWs.send(JSON.stringify({ type: 'error', error: { message: 'OPENAI_API_KEY not set on server.' } }))
    browserWs.close(1011, 'Missing API key')
    return
  }

  let openaiWs = null
  let sessionReady = false
  let started = false
  let authInFlight = false
  let user = null // null = guest
  let profile = null // dietary profile row, null for guests / no restrictions
  let authToken = null // the user's own token — used for their profile + cook-session rows
  let cookState = null // interrupted-cook tail from a recent session, if any
  let memory = null // long-term summary of past sessions, if any
  let intentionalEnd = false // user tapped "End session" — close the cook, don't resume it
  let clientLanguage = null // explicit language pick sent by the app, if any
  let guestId = null // client-generated id for this guest's resume slot, if any
  let cookChargePending = false // this cook is not counted yet; count it once the user actually speaks
  let cookId = null // this cook's id, the same on every connection that belongs to it
  // Free cook time limit (see FREE_COOK_MAX_MINUTES).
  let freeLimited = false // free plan, not a test session
  let cookStartMs = null // when this cook started; null until known
  let clockPending = false // start the clock at the user's first words
  let warnTimer = null
  let endTimer = null
  let limitFallbackTimer = null
  let responseActive = false // OpenAI is generating a response right now
  let pendingLimitSpeech = null // 'warning' | 'final', waiting for Micheli to finish
  let limitPhase = null // null | 'final' (message requested) | 'ended' (app told)
  let finalRequested = false
  let finalResponseId = null
  let isReconnect = false // true only when the client confirms this is its automatic drop-recovery path, not a fresh start
  let sessionLanguage = null // set once decided, so a later flush can persist it
  let activeModel = REALTIME_MODEL // overridden to REALTIME_MODEL_TEST only by a verified VOICE_TEST_TOKEN match
  let isTestSession = false
  let caresOn = false // this signed-in cook is linked to a parent through Micheli Cares
  let caresStoveStillOn = false // a recent session ended with the stove reported "on"
  let caresResponsePending = false // we asked Micheli to speak after a check-in
  // Phase 1 events: identity comes from the auth frame of 1.6+ clients; older
  // clients send none and produce no events. Turns count only non-empty,
  // completed chef responses (incremented where the transcript is captured).
  let evtAnonId = null
  let evtSessionId = null
  let evtAppVersion = null
  let evtVoiceStartMs = null
  let evtTurnCount = 0
  const evtDuration = () => (evtVoiceStartMs ? Math.min(86400, Math.max(0, Math.round((Date.now() - evtVoiceStartMs) / 1000))) : 0)
  const headerLanguage = languageFromHeader(req)
  const pending = []

  // Live transcript of this session (final lines only), used for resume-after-lock.
  const transcript = []
  let linesSinceFlush = 0
  let cookWrite = Promise.resolve()
  const clearCurrentCook = () => {
    cookWrite = cookWrite.then(() => {
      if (authToken && user) return clearCookState(authToken, user.id)
      if (guestId) clearGuestCookState(guestId)
    })
    return cookWrite
  }
  const flushCookState = () => {
    if (intentionalEnd || transcript.length === 0) return
    linesSinceFlush = 0
    const lines = transcript.slice(-14)
    cookWrite = cookWrite.then(() => {
      if (intentionalEnd) return
      if (authToken && user) return saveCookState(authToken, user.id, lines, sessionLanguage)
      if (guestId) saveGuestCookState(guestId, lines, sessionLanguage)
    })
  }

  // ── Free cook time limit ──────────────────────────────────────────────────
  const armCookClock = () => {
    if (!freeLimited || cookStartMs === null || limitPhase) return
    const elapsed = Date.now() - cookStartMs
    const warnIn = FREE_COOK_WARN_MINUTES * cookMinuteMs - elapsed
    const endIn = FREE_COOK_MAX_MINUTES * cookMinuteMs - elapsed
    if (endIn <= 0) { requestLimitSpeech('final'); return }
    if (warnIn > 0) warnTimer = setTimeout(() => requestLimitSpeech('warning'), warnIn)
    endTimer = setTimeout(() => requestLimitSpeech('final'), endIn)
  }
  const requestLimitSpeech = (kind) => {
    if (limitPhase) return // the final message is already on its way
    if (kind === 'final') {
      limitPhase = 'final'
      clearTimeout(warnTimer)
      // Nothing the user says reaches Micheli from here on.
      if (openaiWs && openaiWs.readyState === WebSocket.OPEN) {
        openaiWs.send(JSON.stringify({ type: 'input_audio_buffer.clear' }))
      }
    }
    pendingLimitSpeech = kind
    speakPendingLimit()
  }
  const speakPendingLimit = () => {
    if (!pendingLimitSpeech || responseActive || !sessionReady) return
    if (!openaiWs || openaiWs.readyState !== WebSocket.OPEN) return
    const kind = pendingLimitSpeech
    pendingLimitSpeech = null
    responseActive = true // ours is starting; never stack a second one on it
    if (kind === 'final') {
      finalRequested = true
      // If OpenAI never finishes the message, end the cook anyway.
      limitFallbackTimer = setTimeout(finishTimeLimit, 30 * 1000)
    }
    openaiWs.send(JSON.stringify({
      type: 'response.create',
      response: { instructions: limitSpeechInstruction(kind, sessionLanguage || 'English') },
    }))
  }
  const finishTimeLimit = () => {
    if (limitPhase === 'ended') return
    limitPhase = 'ended'
    clearTimeout(limitFallbackTimer)
    timeLimitedCooks.set(cookPersonKey(user ? user.id : null, guestId), cookStartMs)
    if (timeLimitedCooks.size > 5000) timeLimitedCooks.delete(timeLimitedCooks.keys().next().value)
    // The cook is over: close it on the server too, so it can never be resumed
    // (even if the app's own "end" never arrives on a flaky connection).
    intentionalEnd = true
    void clearCurrentCook()
    try { browserWs.send(JSON.stringify({ type: 'sc.time_limit', minutes: FREE_COOK_MAX_MINUTES })) } catch { /* closing anyway */ }
    // Current apps end the cook themselves once Micheli finishes speaking.
    // Older builds ignore the frame, so close for them after a grace period.
    limitFallbackTimer = setTimeout(() => { try { browserWs.close(1000) } catch { /* already closed */ } }, 60 * 1000)
  }

  // The user just spoke in a cook that is not on record yet.
  const countThisCook = async () => {
    const userId = user ? user.id : null
    const { outcome, cook, used } = await chargeCook({ cookId, userId, guestId, limited: freeLimited })
    if (outcome === 'failed') { cookChargePending = true; return } // try again at their next words
    if (outcome === 'same' && cook.id !== cookId) {
      cookId = cook.id
      await voiceDeps.saveCookId(userId, cookId)
    }
    if (outcome === 'limit') {
      // The last free cook was used by another session after this one opened.
      intentionalEnd = true
      void clearCurrentCook()
      try { browserWs.send(JSON.stringify({ type: 'sc.limit', used, limit: FREE_COOKS_PER_MONTH })) } catch { /* closing anyway */ }
      browserWs.close(1000)
    }
  }

  const startOpenAI = () => {
    if (started || intentionalEnd || browserWs.readyState !== WebSocket.OPEN) return
    started = true
    let openaiHeartbeat = null

    openaiWs = new WebSocket(voiceDeps.realtimeUrl(activeModel), {
    headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
  })

  openaiWs.on('open', () => {
    console.log(`[WS] Connected to OpenAI Realtime (${activeModel}, voice=${REALTIME_VOICE}, user=${user ? user.id : 'guest'}${isTestSession ? ', TEST MODEL' : ''})`)
    const profileLanguage =
      profile && typeof profile.language === 'string' && KNOWN_LANGUAGES.has(profile.language)
        ? profile.language : null
    const resumedLanguage =
      cookState && typeof cookState.language === 'string' && KNOWN_LANGUAGES.has(cookState.language)
        ? cookState.language : null
    sessionLanguage = clientLanguage || profileLanguage || resumedLanguage || headerLanguage || 'English'
    console.log(`[WS] session language: ${sessionLanguage} (resumed=${resumedLanguage || '—'}, pick=${clientLanguage || '—'}, profile=${profileLanguage || '—'}, device=${headerLanguage || '—'})`)
    // NOTE (2026-08-04): the server used to push an `sc.session` status frame to
    // the browser here, and a `language` hint into the transcriber below. Both
    // are held back while we test whether they caused the audio breakup Tai
    // reported on the App Store build (1.4, frozen 2026-07-27), which has never
    // seen either. Everything else about the language fix stays in place.
    openaiWs.send(JSON.stringify({
      type: 'session.update',
      session: {
        type: 'realtime',
        output_modalities: ['audio'],
        // Micheli Cares: the stove check-in tool exists only for linked teens.
        ...(caresOn ? { tools: [CARES_TOOL], tool_choice: 'auto' } : {}),
        instructions:
          MICHELI_PROMPT +
          HEAT_AND_SAFETY_PROMPT +
          languageInstruction(sessionLanguage) +
          dietaryRules(profile) +
          (caresOn ? caresInstruction(caresStoveStillOn) : '') +
          memoryInstruction(memory) +
          (cookState
            ? resumeInstruction(cookState)
            : isReconnect
              ? droppedReconnectInstruction(sessionLanguage)
              : greetingInstruction(profile, sessionLanguage)),
        audio: {
          input: {
            format: { type: 'audio/pcm', rate: 24000 },
            turn_detection: {
              type: 'server_vad',
              // 0.6 -> 0.7 (2026-08-18): quiet-mic hiss was triggering the VAD,
              // feeding near-silence to the transcriber, which hallucinated
              // phantom phrases ("Hello world"/Arabic) that Micheli answered.
              threshold: 0.7,
              prefix_padding_ms: 300,
              silence_duration_ms: 1500,
              create_response: true,
              interrupt_response: true,
            },
            // Same fix: strip room noise before voice detection sees it.
            noise_reduction: { type: 'near_field' },
            // Language hint re-enabled 2026-08-20: without it, accented English
            // was transcribed phonetically in Hebrew letters on screen. Held
            // back 08-04 over an unconfirmed 1.4-build audio-breakup suspicion;
            // 1.5 is live now. Rollback: remove the `language` field.
            transcription: {
              model: 'gpt-4o-transcribe',
              language: CODE_BY_LANGUAGE[sessionLanguage] || 'en',
            },
          },
          output: {
            format: { type: 'audio/pcm', rate: 24000 },
            voice: REALTIME_VOICE,
          },
        },
      },
    }))
    sessionReady = true
    if (cookStartMs !== null) armCookClock()
    for (const msg of pending) {
      if (openaiWs.readyState === WebSocket.OPEN) openaiWs.send(msg)
    }
    pending.length = 0
    // From the next session on, this user gets "Welcome back" instead of the intro.
    // Phase 1 events: intro instruction issued for a first-time authed user.
    // Named micheli_intro_TRIGGERED deliberately — the server cannot verify the
    // audio finished playing, so no completion is claimed (guest limitation:
    // guests have no profile row and produce no intro event).
    if (profile && !profile.has_met_micheli) {
      emitServerEvent('micheli_intro_triggered', evtAnonId, evtSessionId, user ? user.id : null, evtAppVersion)
    }
    markMet(authToken, profile)
    evtVoiceStartMs = Date.now()
    evtTurnCount = 0
    emitServerEvent(isReconnect ? 'voice_session_resumed' : 'voice_session_started', evtAnonId, evtSessionId, user ? user.id : null, evtAppVersion)

    // ── OpenAI-leg keep-alive (ping only, never terminate) ───────────────────
    // Generate periodic traffic so idle proxies don't drop the upstream socket.
    // No missed-pong kill on this side by design — only OpenAI or the browser
    // close ends this leg.
    openaiHeartbeat = setInterval(() => {
      if (openaiWs && openaiWs.readyState === WebSocket.OPEN) openaiWs.ping()
    }, 25000)
  })

  // Micheli Cares: Micheli asked to send a stove check-in. Send it, hand her
  // the result, and let her answer out loud.
  const handleStoveCall = async (call) => {
    let status = null
    try { status = JSON.parse(call.arguments || '{}').status } catch { /* bad args → refused below */ }
    let output
    try {
      output = await cares.checkIn(user.id, status)
    } catch (err) {
      console.error('[cares] check-in failed:', err.message)
      output = 'The check-in could not reach their parent right now. Do not tell the cook it was sent; keep cooking safely.'
    }
    if (intentionalEnd || !openaiWs || openaiWs.readyState !== WebSocket.OPEN) return
    openaiWs.send(JSON.stringify({
      type: 'conversation.item.create',
      item: { type: 'function_call_output', call_id: call.call_id, output },
    }))
    // Share the floor with the free cook time limit: if its final message is
    // under way, or Micheli is already speaking (a time warning, or an answer),
    // don't stack a second reply. The result is in the conversation either way,
    // so she uses it on her next turn.
    if (limitPhase || responseActive || pendingLimitSpeech) return
    if (freeLimited) responseActive = true
    caresResponsePending = true
    openaiWs.send(JSON.stringify({ type: 'response.create' }))
  }

  openaiWs.on('message', (data, isBinary) => {
    if (intentionalEnd) return
    if (caresOn && user && !isBinary) {
      const head = data.toString('utf8', 0, 200)
      if (head.includes('"response.done"')) {
        try {
          const msg = JSON.parse(data.toString('utf8'))
          const calls = (msg.response?.output || []).filter(
            (item) => item && item.type === 'function_call' && item.name === CARES_TOOL.name && item.call_id
          )
          for (const call of calls) void handleStoveCall(call)
        } catch { /* never let check-ins break the audio stream */ }
      } else if (caresResponsePending && head.includes('"error"')) {
        // If the cook was already talking when we asked Micheli to reply, OpenAI
        // says a response is already active. That is harmless (she answers on
        // her next turn), so keep it from showing the cook an error.
        try {
          const msg = JSON.parse(data.toString('utf8'))
          if (msg.type === 'error' && msg.error?.code === 'conversation_already_has_active_response') {
            caresResponsePending = false
            return
          }
        } catch { /* not ours; forward as usual */ }
      } else if (head.includes('"response.created"')) {
        caresResponsePending = false
      }
    }
    if (browserWs.readyState === WebSocket.OPEN) browserWs.send(data, { binary: isBinary })
    if (freeLimited && !isBinary) {
      // Track Micheli's responses so the time-limit messages never cut her off
      // mid-answer, and so the app is told the cook is over only after the
      // final message has finished.
      const head = data.toString('utf8', 0, 60)
      if (head.includes('"response.created"') || head.includes('"response.done"')) {
        try {
          const msg = JSON.parse(data.toString('utf8'))
          const id = msg.response && msg.response.id
          if (msg.type === 'response.created') {
            responseActive = true
            if (finalRequested && !finalResponseId) finalResponseId = id
          } else if (msg.type === 'response.done') {
            responseActive = false
            if (finalResponseId && id === finalResponseId) finishTimeLimit()
            else if (pendingLimitSpeech) speakPendingLimit()
          }
        } catch { /* never let limit tracking break the audio stream */ }
      }
    }
    // Capture final transcript lines for resume-after-lock (signed-in users and tracked guests).
    // Only frames that can carry a finished transcript are parsed — audio deltas are not.
    if (user || guestId) {
      const head = data.toString('utf8', 0, 200)
      if (
        head.includes('output_audio_transcript.done') ||
        head.includes('input_audio_transcription.completed')
      ) {
        try {
          const msg = JSON.parse(data.toString('utf8'))
          let line = null
          if (msg.type === 'response.output_audio_transcript.done' && msg.transcript) {
            line = { who: 'chef', text: String(msg.transcript).slice(0, 500) }
          } else if (
            msg.type === 'conversation.item.input_audio_transcription.completed' &&
            msg.transcript
          ) {
            line = { who: 'user', text: String(msg.transcript).slice(0, 500) }
          }
          if (line && line.text.trim()) {
            // A cook is counted only here: the first time the user really speaks
            // with Micheli, on whichever connection that happens. A session that
            // failed, or that nobody used, is free.
            if (line.who === 'user' && cookChargePending) {
              cookChargePending = false
              void countThisCook()
            }
            // The free cook clock starts with the cook itself.
            if (line.who === 'user' && clockPending) {
              clockPending = false
              cookStartMs = Date.now()
              armCookClock()
            }
            // Phase 1 events: a chef turn counts ONLY here — a completed response
            // with a non-empty transcript. Empty/canceled/malformed responses never land.
            if (line.who === 'chef') evtTurnCount++
            transcript.push(line)
            if (transcript.length > 40) transcript.splice(0, transcript.length - 40)
            if (++linesSinceFlush >= 4) flushCookState()
          }
        } catch { /* never let transcript capture break the audio stream */ }
      }
    }
  })

  openaiWs.on('error', (err) => {
    console.error('[WS] OpenAI error:', err.message)
    if (browserWs.readyState === WebSocket.OPEN) {
      browserWs.send(JSON.stringify({ type: 'error', error: { message: `OpenAI error: ${err.message}` } }))
    }
  })

  openaiWs.on('close', (code) => {
    console.log(`[WS] OpenAI closed: ${code}`)
    if (openaiHeartbeat) { clearInterval(openaiHeartbeat); openaiHeartbeat = null }
    if (browserWs.readyState === WebSocket.OPEN) browserWs.close(1000)
  })
  } // end startOpenAI

  // Auth handshake: the FIRST browser frame may be { type: 'auth', token }.
  // Older app builds never send it — their first frame starts a guest session.
  // A client that connects but sends nothing still gets a session after 4s.
  const authTimer = setTimeout(() => {
    // No auth frame within 4s: sign-in is required, so close instead of
    // starting an anonymous session.
    if (!started && !authInFlight) { try { browserWs.close(1000) } catch { /* already closed */ } }
  }, 4000)

  browserWs.on('message', async (data) => {
    // OpenAI's realtime API accepts ONLY text (JSON) frames — never binary.
    // ws delivers frames as Buffers, so coerce to a string and always send as text,
    // including queued frames replayed after the session opens.
    const text = typeof data === 'string' ? data : data.toString('utf8')

    // A tiny "end_session" frame marks a deliberate End-session tap; never forward it.
    // Clear the cook state right here, on receipt — waiting for the close event to
    // check a flag races the frame against the socket teardown on flaky mobile
    // connections, and a lost race left stale state for the next session to resume.
    if (text.length < 60 && text.includes('"end_session"')) {
      try {
        if (JSON.parse(text).type === 'end_session') {
          intentionalEnd = true
          clearTimeout(authTimer)
          void clearCurrentCook()
          return
        }
      } catch { /* fall through — treat as a normal frame */ }
    }

    if (!started) {
      if (authInFlight) { pending.push(text); return } // frames racing the token check
      let parsed = null
      try { parsed = JSON.parse(text) } catch { /* not JSON — treat as normal frame */ }
      if (parsed && parsed.type === 'auth') {
        if (typeof parsed.language === 'string' && KNOWN_LANGUAGES.has(parsed.language.trim())) {
          clientLanguage = parsed.language.trim()
        }
        isReconnect = parsed.isReconnect === true
        // Phase 1 events identity (1.6+ clients only; UUIDs re-validated on emit).
        if (typeof parsed.anonId === 'string') evtAnonId = parsed.anonId
        if (typeof parsed.sessionId === 'string') evtSessionId = parsed.sessionId
        if (typeof parsed.appVersion === 'string') evtAppVersion = parsed.appVersion
        const voiceTestToken = process.env.VOICE_TEST_TOKEN
        if (voiceTestToken && typeof parsed.testToken === 'string' && parsed.testToken === voiceTestToken) {
          activeModel = REALTIME_MODEL_TEST
          isTestSession = true
        }
        authInFlight = true
        clearTimeout(authTimer)
        user = await voiceDeps.verifyUser(parsed.token)
        if (user) {
          authToken = parsed.token
          // A missing profiles row is created before it is read (never throws).
          await voiceDeps.ensureProfile(user.id, parsed.token)
          let caresParents = []
          ;[profile, cookState, memory, caresParents] = await Promise.all([
            voiceDeps.loadProfile(parsed.token),
            voiceDeps.loadCookState(parsed.token),
            voiceDeps.loadMemory(parsed.token),
            Promise.resolve().then(() => voiceDeps.loadCaresParents(user.id)).catch(() => []),
          ])
          caresOn = Array.isArray(caresParents) && caresParents.length > 0
          if (caresOn) caresStoveStillOn = cares.sessionStarted(user.id) === 'resumed-on'
        } else if (!isTestSession) {
          // Sign-in is required. No verified user means no voice session:
          // tell the app, then close before any OpenAI cost is incurred.
          console.log('[WS] auth: refused (no signed-in user)')
          authInFlight = false
          try { browserWs.send(JSON.stringify({ type: 'sc.auth_required' })) } catch { /* closing anyway */ }
          browserWs.close(1000)
          return
        }
        console.log(`[WS] auth: ${user ? `user ${user.id}` : guestId ? 'guest (tracked)' : 'guest'}${profile ? ' (profile loaded)' : ''}${cookState ? ' (resuming cook)' : ''}${memory ? ' (memory loaded)' : ''}${isReconnect ? ' (reconnect)' : ''}${isTestSession ? ' (TEST MODEL)' : ''}`)
        // authInFlight stays true through the cook-gate lookups below. Clearing it
        // here let the app's first frames (greeting, audio) land during those
        // awaits, hit the "no auth frame" branch and get sc.auth_required, so a
        // signed-in user saw "Please sign in" (Nov 1 2026). Cleared right before
        // startOpenAI() instead; the queued frames replay once the session opens.
        if (intentionalEnd) { await clearCurrentCook(); return }
        // Which cook is this, and is it on record yet? Coming back (a resume or a
        // reconnect) is only free when the cook it continues was already counted.
        // Before Dec 23 2026 every return was assumed counted, so a cook whose
        // first connection dropped after the greeting was never counted at all.
        const cookUserId = user ? user.id : null
        const isPlus = !!(profile && profile.plan === 'plus')
        // How long after it began a free cook can still be returned to: its time
        // limit, plus the resume window only if it was left open (not ended).
        const freeCookSpan = FREE_COOK_MAX_MINUTES * cookMinuteMs + (cookState ? RESUME_WINDOW_MS : 0)
        // Free cook time limit: Plus users and verified test sessions are never limited.
        freeLimited = !isTestSession && !isPlus && !!(user || guestId)
        if (freeLimited) activeModel = REALTIME_MODEL_FREE
        if (!isTestSession && (user || guestId)) {
          let counted = null // the counted cook this session belongs to; undefined = could not tell
          const storedId = isReconnect || cookState ? await voiceDeps.loadCookId(cookUserId) : null
          if (storedId) {
            cookId = storedId
            counted = await voiceDeps.findCook(storedId, cookUserId)
            // Past that span, a "reconnect" is a new cook, whatever the app says.
            if (counted && freeLimited && Date.now() - counted.startedAt >= freeCookSpan) {
              cookId = null
              counted = null
            }
          } else {
            // A fresh start soon after a counted cook began is that same cook. A
            // return with no saved id (a cook from before ids) gets the full span.
            const span = isReconnect || cookState ? freeCookSpan : SAME_COOK_WINDOW_MS
            const last = await voiceDeps.lastCook(cookUserId, guestId)
            counted = last && Date.now() - last.startedAt >= span ? null : last
          }
          if (counted) {
            cookId = counted.id
            // The same cook continues: keep its clock, never reset it.
            if (freeLimited) {
              if (timeLimitedCooks.get(cookPersonKey(cookUserId, guestId)) === counted.startedAt) {
                // Final message already delivered for this cook: straight to the upgrade screen.
                try { browserWs.send(JSON.stringify({ type: 'sc.time_limit', minutes: FREE_COOK_MAX_MINUTES })) } catch { /* closing anyway */ }
                browserWs.close(1000)
                return
              }
              cookStartMs = counted.startedAt
            }
          } else {
            // Free-plan gate: 3 cooks per month, Plus unlimited. Applies to every
            // cook that is not on record, reconnecting or not. A lookup failure
            // fails open - billing must never break dinner.
            if (freeLimited && counted === null) {
              const used = await voiceDeps.monthlyCookCount(cookUserId, guestId)
              const hasBonus = used === FREE_COOKS_PER_MONTH && cookUserId &&
                await voiceDeps.tryBonusCook(cookUserId)
              if (used !== null && used >= FREE_COOKS_PER_MONTH && !hasBonus) {
                try { browserWs.send(JSON.stringify({ type: 'sc.limit', used, limit: FREE_COOKS_PER_MONTH })) } catch { /* closing anyway */ }
                browserWs.close(1000)
                return
              }
            }
            if (!cookId) cookId = randomUUID()
            // Not counted yet: only once the user actually talks with Micheli
            // (see the transcript capture in startOpenAI). Nov 8 2026: a cook
            // charged here, at connect, was lost to a session that never worked.
            cookChargePending = true
          }
          // Saved before Micheli says a word, so a drop at any point finds it.
          if (cookId !== storedId) await voiceDeps.saveCookId(cookUserId, cookId)
        }
        clockPending = freeLimited && cookStartMs === null
        authInFlight = false
        startOpenAI()
        return // the auth frame itself is never forwarded to OpenAI
      }
      // Old client that never sends an auth frame: sign-in is required now.
      clearTimeout(authTimer)
      try { browserWs.send(JSON.stringify({ type: 'sc.auth_required' })) } catch { /* closing anyway */ }
      browserWs.close(1000)
      return
    }

    if (limitPhase) return // free cook time is up: the mic no longer reaches Micheli
    if (sessionReady && openaiWs && openaiWs.readyState === WebSocket.OPEN) openaiWs.send(text)
    else pending.push(text)
  })

  // ── Browser-leg heartbeat ──────────────────────────────────────────────────
  // Railway idle-closes a quiet WebSocket (~60s → 1005). Ping every 25s; if two
  // pings go unanswered the leg is dead — terminate so the close handler below
  // (flush cook state, close the OpenAI leg) runs cleanly.
  let browserMissedPongs = 0
  browserWs.on('pong', () => { browserMissedPongs = 0 })
  const browserHeartbeat = setInterval(() => {
    if (browserWs.readyState !== WebSocket.OPEN) return
    if (browserMissedPongs >= 2) {
      console.log('[WS] Browser leg unresponsive (2 missed pongs) — terminating')
      browserWs.terminate()
      return
    }
    browserMissedPongs++
    browserWs.ping()
  }, 25000)

  browserWs.on('close', (code) => {
    console.log(`[WS] Browser disconnected: ${code}`)
    // Phase 1 events: deliberate goodbye vs disconnect. The raw numeric close
    // code is stored as-is — no interpretation, no invented reasons.
    if (evtVoiceStartMs) {
      const props = { turn_count: Math.min(999, evtTurnCount), duration_seconds: evtDuration() }
      if (intentionalEnd) {
        emitServerEvent('voice_session_ended', evtAnonId, evtSessionId, user ? user.id : null, evtAppVersion, props)
      } else {
        // Raw code stored ONLY when the socket supplied a valid one; never invented.
        if (Number.isInteger(code) && code >= 0 && code <= 4999) props.close_code = code
        emitServerEvent('voice_session_disconnected', evtAnonId, evtSessionId, user ? user.id : null, evtAppVersion, props)
      }
      evtVoiceStartMs = null
    }
    clearTimeout(authTimer)
    clearInterval(browserHeartbeat)
    clearTimeout(warnTimer)
    clearTimeout(endTimer)
    clearTimeout(limitFallbackTimer)
    // Micheli Cares safety net: last word was "stove on" → parent hears in 5 min
    // unless the teen reports "off" first.
    if (caresOn && user) cares.sessionEnded(user.id)
    if (!intentionalEnd) {
      flushCookState() // phone locked / app switched — save where they were
    } // else: cook state was already cleared when the end_session frame arrived
    // Either way, distill this session into long-term memory (fire and forget).
    if (user && authToken) summarizeAndSaveMemory(authToken, user.id, memory, transcript.slice())
    if (openaiWs && openaiWs.readyState === WebSocket.OPEN) openaiWs.close(1000)
  })

  browserWs.on('error', (err) => console.error('[WS] Browser error:', err.message))
})

// ── Static (Vite build) ──────────────────────────────────────────────────────
app.use(express.static(join(__dirname, 'dist')))
app.get('*', (_req, res) => res.sendFile(join(__dirname, 'dist', 'index.html')))

if (!process.env.SC_TEST_NO_LISTEN) {
  server.listen(PORT, () => {
    console.log(`\n  ShareChef AI  →  http://localhost:${PORT}`)
    console.log(`  Realtime WS   →  /ws/realtime  (${REALTIME_MODEL}, ${REALTIME_VOICE})`)
    console.log(`  API key       →  ${process.env.OPENAI_API_KEY ? '✓ configured' : '✗ MISSING'}\n`)
    void checkPlusSchema()
  })
}

// Test-only surface (harmless in production; used by tests/ with SC_TEST_NO_LISTEN=1).
export const __test = {
  validateEvent,
  validateCookLines,
  normalizeRecipe,
  setCookUserVerifier(fn) { cookUserVerifier = fn },
  EVENT_NAMES_CLIENT,
  EVENT_NAMES_SERVER,
  emitServerEvent,
  performAccountDeletion,
  setDeletionUserVerifier(fn) { deletionUserVerifier = fn },
  resetDeletionUserVerifier() { deletionUserVerifier = verifyUserForDeletion },
  setPlusSeams({ verifyUser: v, revenueCatPlan: rc, planWriter: pw }) {
    if (v) plusUserVerifier = v
    if (rc) plusRevenueCatPlan = rc
    if (pw !== undefined) planWriter = pw
  },
  resetPlusSeams() {
    plusUserVerifier = (token) => verifyUser(token)
    plusRevenueCatPlan = (userId) => revenueCatPlan(userId)
    planWriter = null
  },
  resetDeleteRateLimit() { deleteBuckets.clear() },
  server,
  setVoiceSeams(seams) { Object.assign(voiceDeps, seams) },
  FREE_COOK_MAX_MINUTES,
  FREE_COOK_WARN_MINUTES,
  setCookTimeScale(ms) { cookMinuteMs = ms },
  resetCookTimeScale() { cookMinuteMs = 60 * 1000; timeLimitedCooks.clear() },
  setDataClients(c) { Object.assign(dataClients, c) },
  resetDataClients() { Object.assign(dataClients, defaultDataClients) },
  saveCookState,
  clearCookState,
  writeMemory,
  resetVoiceSeams() { Object.assign(voiceDeps, defaultVoiceDeps) },
  FREE_COOKS_PER_MONTH,
  setProfileSeams({ verifyUser: v }) { if (v) profileUserVerifier = v },
  resetProfileSeams() { profileUserVerifier = (token) => verifyUser(token) },
  resetKnownProfiles() { knownProfiles.clear() },
}
