// Install channel tests. Run: node tests/install-channel.test.mjs
//
// Installing the App Store app over a TestFlight build keeps the saved login,
// so a "fresh" install skipped sign-up (Dec 15 2026). checkInstallChannel()
// signs out exactly once when the build's source changes, and never signs out
// an existing user just because they updated the app.
//
// Compiles the real source; no React, no Capacitor, no simulator.
import { execSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const OUT = new URL('./.compiled-installchannel/', import.meta.url).pathname
mkdirSync(OUT, { recursive: true })
execSync(
  `npx tsc src/lib/installChannel.ts ` +
  `--outDir ${OUT} --module esnext --target es2020 --moduleResolution bundler --strict --skipLibCheck`,
  { stdio: 'inherit' }
)
const { checkInstallChannel } = await import(pathToFileURL(`${OUT}installChannel.js`).href)

const results = []
function eq(name, actual, expected) {
  const pass = JSON.stringify(actual) === JSON.stringify(expected)
  results.push(pass)
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${pass ? '' : ` — got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)}`}`)
}

function device({ current, stored = null, signOutFails = false, currentThrows = false }) {
  const d = { stored, signOuts: 0 }
  d.deps = {
    current: async () => { if (currentThrows) throw new Error('no plugin'); return current },
    readStored: async () => d.stored,
    writeStored: async (c) => { d.stored = c },
    signOut: async () => { if (signOutFails) throw new Error('offline'); d.signOuts++ },
  }
  return d
}

{
  const d = device({ current: 'appstore', stored: 'testflight' })
  eq('App Store over TestFlight: signs out', await checkInstallChannel(d.deps), 'signed-out')
  eq('  ...exactly once', d.signOuts, 1)
  eq('  ...and remembers the App Store', d.stored, 'appstore')
  eq('  next launch keeps the new login', await checkInstallChannel(d.deps), 'kept')
  eq('  ...no second sign-out', d.signOuts, 1)
}
{
  const d = device({ current: 'testflight', stored: 'appstore' })
  eq('TestFlight over App Store: signs out', await checkInstallChannel(d.deps), 'signed-out')
}
{
  const d = device({ current: 'appstore', stored: null })
  eq('Existing user updating (nothing saved yet): keeps login', await checkInstallChannel(d.deps), 'kept')
  eq('  ...no sign-out', d.signOuts, 0)
  eq('  ...remembers the channel', d.stored, 'appstore')
}
{
  const d = device({ current: 'appstore', stored: 'appstore' })
  eq('Same channel: keeps login', await checkInstallChannel(d.deps), 'kept')
  eq('  ...no sign-out', d.signOuts, 0)
}
{
  const d = device({ current: null, stored: 'testflight' })
  eq('Channel unknown (web/old build): does nothing', await checkInstallChannel(d.deps), 'unknown')
  eq('  ...stored value untouched', d.stored, 'testflight')
}
{
  const d = device({ current: 'appstore', stored: 'testflight', currentThrows: true })
  eq('Plugin missing: never throws, does nothing', await checkInstallChannel(d.deps), 'unknown')
}
{
  const d = device({ current: 'appstore', stored: 'testflight', signOutFails: true })
  eq('Sign-out fails: reports unknown', await checkInstallChannel(d.deps), 'unknown')
  eq('  ...keeps old channel so it retries next launch', d.stored, 'testflight')
}

const failed = results.filter((r) => !r).length
console.log(`\n${results.length - failed}/${results.length} passed`)
if (failed) process.exit(1)
