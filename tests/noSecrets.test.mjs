// node tests/noSecrets.test.mjs — nothing secret may be committed. Scans every file git
// tracks for private keys, service-account files and key-looking values, and checks that
// the files that hold secrets are ignored.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

let pass = 0, fail = 0
function it(name, fn) {
  try { fn(); console.log(`  ok   ${name}`); pass++ }
  catch (e) { console.log(`  FAIL ${name}\n       ${e.message.split('\n')[0]}`); fail++ }
}

const tracked = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean)
const isText = (f) => !/\.(xlsx|png|jpe?g|gif|ico|woff2?|pdf|zip)$/i.test(f)
const read = (f) => { try { return readFileSync(f, 'utf8') } catch { return '' } }

console.log('\nwhat is committed')
it('no private key is in any tracked file', () => {
  const bad = tracked.filter(isText).filter(f => /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(read(f)))
  assert.deepEqual(bad, [])
})
it('no service-account file is tracked', () => {
  const bad = tracked.filter(f => /(service[-_]?account|firebase-adminsdk|\.pem$|\.p12$|\.pfx$|\.key$)/i.test(f))
  assert.deepEqual(bad, [])
})
it('no tracked file holds a service-account JSON', () => {
  const bad = tracked.filter(isText).filter(f => /"type"\s*:\s*"service_account"/.test(read(f)))
  assert.deepEqual(bad, [])
})
it('the real settings files are not tracked', () => {
  assert.deepEqual(tracked.filter(f => /(^|\/)\.env(\..+)?$/.test(f) && !/\.example$/.test(f)), [])
})
it('no API key or token is written into the code', () => {
  const pattern = /(SYNC_API_KEYS?|FIREBASE_SERVICE_ACCOUNT)\s*[:=]\s*['"`][A-Za-z0-9+/=_-]{24,}['"`]/
  const bad = tracked.filter(isText).filter(f => !f.startsWith('tests/')).filter(f => pattern.test(read(f)))
  assert.deepEqual(bad, [])
})

console.log('\nwhat is ignored')
const ignored = (p) => { try { execFileSync('git', ['check-ignore', '-q', p]); return true } catch { return false } }
for (const p of ['.env', '.env.local', '.env.production', 'serviceAccount.json', 'service-account.json', 'punx-dtr-firebase-adminsdk-abc.json', 'key.pem', 'private.key', '.vercel/project.json']) {
  it(`${p} is ignored`, () => assert.ok(ignored(p), `${p} would be committed`))
}

console.log('\nthe API itself')
it('the API never logs or echoes the key', () => {
  for (const f of ['api/_lib/sync.js', 'api/sync/[resource].js', 'api/sync/index.js']) {
    const code = read(f)
    assert.ok(!/console\.(log|error|warn)\([^)]*(authHeader|authorization|given)/i.test(code), `${f} logs the key`)
  }
})
it('the API can only read: no write calls to the database exist', () => {
  const code = read('api/_lib/firestore.js')
  assert.ok(!/:commit|:batchWrite|:beginTransaction/.test(code), 'firestore.js talks to a write endpoint')
})

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
