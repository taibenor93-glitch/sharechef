// Profile-once tests. Run: node tests/profile-once.test.mjs
//
// After sign-in the app sent up to 7 profile inserts at once and 6 failed with
// 409 (Dec 25 2026). makeEnsureProfile() must create the row once, retry after
// a failure, keep the signup diet answers until they are saved, and never
// change an existing row.
//
// Compiles the real source; no React, no Supabase.
import { execSync } from 'node:child_process'
import { mkdirSync, readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const OUT = new URL('./.compiled-profileonce/', import.meta.url).pathname
mkdirSync(OUT, { recursive: true })
execSync(
  `npx tsc src/lib/ensureProfile.ts ` +
  `--outDir ${OUT} --module esnext --target es2020 --moduleResolution bundler --strict --skipLibCheck`,
  { stdio: 'inherit' }
)
const { makeEnsureProfile } = await import(pathToFileURL(`${OUT}ensureProfile.js`).href)

const results = []
function eq(name, actual, expected) {
  const pass = JSON.stringify(actual) === JSON.stringify(expected)
  results.push(pass)
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${pass ? '' : ` — got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)}`}`)
}

// A fake database that behaves like Supabase: a slow network, a unique id.
function fakeDb({ rows = {}, pending = null, failInserts = 0, failReads = 0 } = {}) {
  const db = { rows: { ...rows }, pending, selects: 0, inserts: 0, updates: 0, failInserts, failReads }
  const wait = () => new Promise((r) => setTimeout(r, 5))
  db.deps = {
    async exists(id) {
      db.selects++
      await wait()
      if (db.failReads > 0) { db.failReads--; throw new Error('network') }
      return id in db.rows
    },
    async insert(row) {
      db.inserts++
      await wait()
      if (db.failInserts > 0) { db.failInserts--; throw new Error('network') }
      if (row.id in db.rows) return 'duplicate'
      db.rows[row.id] = row
      return 'inserted'
    },
    readPending() { return db.pending ?? {} },
    clearPending() { db.pending = null },
  }
  return db
}

// 1. Seven sign-in events at once: one read, one insert.
{
  const db = fakeDb({ pending: { celiac: true, allergies: ['peanuts'] } })
  const ensure = makeEnsureProfile(db.deps)
  await Promise.all(Array.from({ length: 7 }, () => ensure('u1')))
  eq('7 events at once: 1 read', db.selects, 1)
  eq('7 events at once: 1 insert', db.inserts, 1)
  eq('signup answers saved', [db.rows.u1.celiac, db.rows.u1.allergies], [true, ['peanuts']])
  eq('answers cleared after save', db.pending, null)
}

// 2. Later events after success do nothing.
{
  const db = fakeDb()
  const ensure = makeEnsureProfile(db.deps)
  await ensure('u1')
  await ensure('u1'); await ensure('u1')
  eq('after success: no more reads', db.selects, 1)
  eq('after success: no more inserts', db.inserts, 1)
}

// 3. Existing row: never inserted over, never changed.
{
  const existing = { id: 'u1', gluten_free: true, dairy_free: true, kosher: true, celiac: true, allergies: ['shellfish'] }
  const db = fakeDb({ rows: { u1: existing }, pending: { celiac: false } })
  const ensure = makeEnsureProfile(db.deps)
  await Promise.all([ensure('u1'), ensure('u1')])
  eq('existing row: no insert', db.inserts, 0)
  eq('existing row unchanged', db.rows.u1, existing)
}

// 4. Insert fails once: kept answers, next event retries and saves.
{
  const db = fakeDb({ pending: { kosher: true }, failInserts: 1 })
  const ensure = makeEnsureProfile(db.deps)
  await ensure('u1')
  eq('failed insert: no row yet', 'u1' in db.rows, false)
  eq('failed insert: answers kept', db.pending, { kosher: true })
  await ensure('u1')
  eq('retry: row saved', db.rows.u1?.kosher, true)
  eq('retry: answers cleared', db.pending, null)
}

// 5. Read fails once: no insert on a failed read, next event retries.
{
  const db = fakeDb({ failReads: 1 })
  const ensure = makeEnsureProfile(db.deps)
  await ensure('u1')
  eq('failed read: no insert', db.inserts, 0)
  await ensure('u1')
  eq('retry after failed read: saved', 'u1' in db.rows, true)
}

// 6. Duplicate (row made elsewhere at the same moment) counts as done.
{
  const db = fakeDb()
  db.deps.exists = async () => { db.selects++; return false }
  db.rows.u1 = { id: 'u1', gluten_free: true, dairy_free: false, kosher: false, celiac: false, allergies: [] }
  const before = JSON.stringify(db.rows.u1)
  const ensure = makeEnsureProfile(db.deps)
  await ensure('u1'); await ensure('u1')
  eq('duplicate: row unchanged', JSON.stringify(db.rows.u1), before)
  eq('duplicate: counted as done', db.inserts, 1)
}

// 7. Two different users each get their own row.
{
  const db = fakeDb()
  const ensure = makeEnsureProfile(db.deps)
  await Promise.all([ensure('u1'), ensure('u2'), ensure('u1'), ensure('u2')])
  eq('two users: 2 inserts', db.inserts, 2)
  eq('two users: both saved', Object.keys(db.rows).sort(), ['u1', 'u2'])
}

// 8. Empty user id does nothing.
{
  const db = fakeDb()
  const ensure = makeEnsureProfile(db.deps)
  await ensure('')
  eq('empty id: nothing sent', db.selects + db.inserts, 0)
}

// 9. The app uses the once-only version, and never updates profiles on sign-in.
{
  const src = readFileSync(new URL('../src/hooks/useAuth.ts', import.meta.url), 'utf8')
  eq('useAuth uses makeEnsureProfile', /makeEnsureProfile\(/.test(src), true)
  eq('useAuth has no profile update/upsert', /\.(update|upsert)\(/.test(src), false)
}

const failed = results.filter((r) => !r).length
console.log(`\n${results.length - failed}/${results.length} passed`)
if (failed) process.exit(1)
