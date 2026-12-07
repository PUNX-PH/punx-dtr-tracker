// node tests/syncSecurity.test.mjs — the safety rules around the sync API: the keys, the
// limits, the parameter checks, the audit trail, and the order the checks run in.
import assert from 'node:assert/strict'
import {
  MIN_KEY_LENGTH, RATE_PER_MINUTE, LOCKOUT_FAILURES, SECURITY_HEADERS,
  parseKeys, matchKey, createLimiter, clientIp, checkParams, auditEntry,
} from '../api/_lib/security.js'
import { handleSync } from '../api/_lib/sync.js'

let pass = 0, fail = 0
async function it(name, fn) {
  try { await fn(); console.log(`  ok   ${name}`); pass++ }
  catch (e) { console.log(`  FAIL ${name}\n       ${e.message.split('\n')[0]}`); fail++ }
}

const A = 'a'.repeat(40)
const B = 'b'.repeat(40)

console.log('\nthe keys')
await it('a plain SYNC_API_KEY still works, as "default"', () => {
  const r = parseKeys({ SYNC_API_KEY: A })
  assert.equal(r.error, null); assert.equal(r.keys[0].label, 'default')
})
await it('labelled keys with an optional last day are read', () => {
  const r = parseKeys({ SYNC_API_KEYS: `senior:${A}:2027-06-30, payroll:${B}` })
  assert.equal(r.error, null); assert.equal(r.keys.length, 2)
  assert.equal(r.keys[0].label, 'senior'); assert.ok(r.keys[0].expires instanceof Date)
  assert.equal(r.keys[1].expires, null)
})
await it('a key shorter than the minimum is refused, and the message never repeats it', () => {
  const short = 'tooshort'
  const r = parseKeys({ SYNC_API_KEYS: `senior:${short}` })
  assert.match(r.error, new RegExp(String(MIN_KEY_LENGTH))); assert.ok(!r.error.includes(short)); assert.equal(r.keys.length, 0)
})
await it('bad labels, bad dates and malformed entries are all reported', () => {
  assert.match(parseKeys({ SYNC_API_KEYS: `bad label!:${A}` }).error, /label/)
  assert.match(parseKeys({ SYNC_API_KEYS: `senior:${A}:30-06-2027` }).error, /end date/)
  assert.match(parseKeys({ SYNC_API_KEYS: `justonething` }).error, /label:key/)
  assert.match(parseKeys({ SYNC_API_KEYS: `a:b:c:d` }).error, /label:key/)
})
await it('nothing set at all is an error that says what to add', () => {
  assert.match(parseKeys({}).error, /SYNC_API_KEYS/)
  assert.match(parseKeys({ SYNC_API_KEY: '   ' }).error, /SYNC_API_KEYS/)
})
await it('the right key is matched to its label; a wrong one is not', () => {
  const { keys } = parseKeys({ SYNC_API_KEYS: `senior:${A},payroll:${B}` })
  assert.deepEqual(matchKey(B, keys), { ok: true, label: 'payroll' })
  assert.equal(matchKey('c'.repeat(40), keys).ok, false)
  assert.equal(matchKey('', keys).ok, false)
  assert.equal(matchKey(A + 'x', keys).ok, false) // one character too many
  assert.equal(matchKey(A.slice(0, -1), keys).ok, false) // one too few
})
await it('a key stops working after its last day, but not before it ends', () => {
  const { keys } = parseKeys({ SYNC_API_KEYS: `senior:${A}:2027-06-30` })
  assert.equal(matchKey(A, keys, new Date('2027-06-30T15:00:00Z')).ok, true) // 11 PM Manila on the last day
  const late = matchKey(A, keys, new Date('2027-06-30T16:00:00Z')) // midnight Manila
  assert.equal(late.ok, false); assert.equal(late.reason, 'expired'); assert.equal(late.label, 'senior')
})
await it('rotating: the old and the new key both work until the old one ends', () => {
  const { keys } = parseKeys({ SYNC_API_KEYS: `old:${A}:2027-01-31,new:${B}` })
  assert.equal(matchKey(A, keys, new Date('2027-01-15T00:00:00Z')).ok, true)
  assert.equal(matchKey(B, keys, new Date('2027-01-15T00:00:00Z')).ok, true)
  assert.equal(matchKey(A, keys, new Date('2027-02-02T00:00:00Z')).ok, false)
  assert.equal(matchKey(B, keys, new Date('2027-02-02T00:00:00Z')).ok, true)
})
await it('the stored form of a key is a hash, not the key', () => {
  const { keys } = parseKeys({ SYNC_API_KEY: A })
  assert.ok(!JSON.stringify(keys).includes(A))
})

console.log('\nthe limits')
await it('a limiter allows up to the ceiling, then says how long to wait', () => {
  let t = 0
  const lim = createLimiter({ windowMs: 60_000, max: 3, now: () => t })
  for (let i = 0; i < 3; i++) assert.equal(lim.hit('ip').allowed, true)
  const over = lim.hit('ip')
  assert.equal(over.allowed, false); assert.ok(over.retryAfter >= 1 && over.retryAfter <= 60)
})
await it('the window slides: the limiter lets go once the old hits age out', () => {
  let t = 0
  const lim = createLimiter({ windowMs: 60_000, max: 2, now: () => t })
  lim.hit('ip'); lim.hit('ip')
  assert.equal(lim.hit('ip').allowed, false)
  t = 60_001
  assert.equal(lim.hit('ip').allowed, true)
})
await it('addresses are counted separately', () => {
  const lim = createLimiter({ windowMs: 60_000, max: 1 })
  assert.equal(lim.hit('a').allowed, true); assert.equal(lim.hit('a').allowed, false)
  assert.equal(lim.hit('b').allowed, true)
})
await it('blocked() looks without counting', () => {
  const lim = createLimiter({ windowMs: 60_000, max: 2 })
  for (let i = 0; i < 10; i++) assert.equal(lim.blocked('ip').blocked, false)
  lim.hit('ip'); lim.hit('ip')
  assert.equal(lim.blocked('ip').blocked, true)
})
await it('the caller address comes from Vercel, taking the first when there are several', () => {
  assert.equal(clientIp({ 'x-vercel-forwarded-for': '1.2.3.4, 5.6.7.8' }), '1.2.3.4')
  assert.equal(clientIp({ 'x-real-ip': '9.9.9.9' }), '9.9.9.9')
  assert.equal(clientIp({}), 'unknown')
})

console.log('\nthe web address')
await it('a key in the address is refused whatever the parameter is called', () => {
  for (const n of ['key', 'api_key', 'apikey', 'token', 'access_token', 'secret', 'password', 'Authorization']) {
    const r = checkParams('users', { [n]: 'x' })
    assert.equal(r.status, 400); assert.match(r.error, /Never put the key/)
  }
})
await it('unknown parameters are refused, naming what the resource does take', () => {
  assert.match(checkParams('users', { foo: '1' }).error, /Unknown parameter: foo.*includeRemoved/)
  assert.match(checkParams('cutoffs', { foo: '1' }).error, /takes none/)
  assert.equal(checkParams('logs', { from: '2026-11-01', to: '2026-11-02', employeeId: 'u_1' }), null)
})
await it('ids and flags must look like ids and flags', () => {
  assert.match(checkParams('submissions', { cutoff: '../../etc' }).error, /not a valid id/)
  assert.match(checkParams('logs', { from: 'a', to: 'b', employeeId: 'x y' }).error, /not a valid id/)
  assert.match(checkParams('submissions', { cutoff: 'a'.repeat(200) }).error, /not a valid id/)
  assert.match(checkParams('users', { includeRemoved: 'yes' }).error, /0 or 1/)
  assert.equal(checkParams('users', { includeRemoved: '0' }), null)
})

console.log('\nthe answers')
await it('every answer is told not to be stored, framed or sniffed', () => {
  assert.equal(SECURITY_HEADERS['Cache-Control'], 'no-store')
  assert.equal(SECURITY_HEADERS['X-Content-Type-Options'], 'nosniff')
  assert.equal(SECURITY_HEADERS['X-Frame-Options'], 'DENY')
  assert.match(SECURITY_HEADERS['Strict-Transport-Security'], /max-age=\d+/)
})
await it('the audit line has who, what and the result — and no values', () => {
  const e = auditEntry({ now: new Date('2026-12-07T00:00:00Z'), label: 'senior', ip: '1.2.3.4', resource: 'logs', query: { to: '2026-11-02', from: '2026-11-01', employeeId: 'secret-person' }, status: 200, count: 5 })
  assert.deepEqual(e.params, ['employeeId', 'from', 'to']) // names only, sorted
  assert.ok(!JSON.stringify(e).includes('secret-person')); assert.ok(!JSON.stringify(e).includes('2026-11-01'))
  assert.equal(e.label, 'senior'); assert.equal(e.status, 200)
})

console.log('\nthe whole request, in order')
const env = { SYNC_API_KEYS: `senior:${A}:2027-06-30,payroll:${B}` }
const good = `Bearer ${A}`
let touched = 0
const getDb = () => { touched++; return { runQuery: async () => [{ id: 'u1', name: 'Juan' }] } }
const base = () => ({ method: 'GET', resource: 'users', query: {}, authHeader: good, ip: '1.1.1.1', env, getDb, now: () => new Date('2026-12-07T00:00:00Z') })
const fresh = () => ({ rate: createLimiter({ windowMs: 60_000, max: RATE_PER_MINUTE }), failures: createLimiter({ windowMs: 900_000, max: LOCKOUT_FAILURES }) })

await it('a good key gets the data, and the audit names the key, not the secret', async () => {
  touched = 0; const log = []
  const r = await handleSync({ ...base(), limits: fresh(), audit: e => log.push(e) })
  assert.equal(r.status, 200); assert.equal(touched, 1)
  assert.equal(log.length, 1); assert.equal(log[0].label, 'senior'); assert.equal(log[0].count, 1)
  assert.ok(!JSON.stringify(log).includes(A))
})
await it('a key in the address is refused with 400 and is never logged', async () => {
  touched = 0; const log = []
  const r = await handleSync({ ...base(), query: { key: A }, authHeader: undefined, limits: fresh(), audit: e => log.push(e) })
  assert.equal(r.status, 400); assert.equal(touched, 0)
  assert.ok(!JSON.stringify(log).includes(A)); assert.ok(!JSON.stringify(r).includes(A))
})
await it('an expired key is told so, and the database is not touched', async () => {
  touched = 0
  const r = await handleSync({ ...base(), now: () => new Date('2027-07-01T00:00:00Z'), limits: fresh() })
  assert.equal(r.status, 401); assert.match(r.body.error, /expired/); assert.equal(touched, 0)
})
await it('a wrong key and an unknown key get the same answer', async () => {
  const a = await handleSync({ ...base(), authHeader: 'Bearer ' + 'z'.repeat(40), limits: fresh() })
  const b = await handleSync({ ...base(), authHeader: 'Bearer short', limits: fresh() })
  assert.equal(a.status, 401); assert.deepEqual(a.body, b.body)
})
await it('repeated wrong keys lock the address out — even for the right key — until it passes', async () => {
  touched = 0
  let t = new Date('2026-12-07T00:00:00Z').getTime()
  const limits = {
    rate: createLimiter({ windowMs: 60_000, max: 1000, now: () => t }),
    failures: createLimiter({ windowMs: 900_000, max: LOCKOUT_FAILURES, now: () => t }),
  }
  const go = (authHeader) => handleSync({ ...base(), authHeader, limits, now: () => new Date(t) })
  for (let i = 0; i < LOCKOUT_FAILURES; i++) assert.equal((await go('Bearer ' + 'x'.repeat(40))).status, 401)
  const locked = await go(good)
  assert.equal(locked.status, 429); assert.ok(Number(locked.headers['Retry-After']) > 0); assert.equal(touched, 0)
  t += 16 * 60_000
  assert.equal((await go(good)).status, 200)
})
await it('another address is not locked out by someone else\'s wrong keys', async () => {
  const limits = fresh()
  for (let i = 0; i < LOCKOUT_FAILURES; i++) await handleSync({ ...base(), authHeader: 'Bearer ' + 'x'.repeat(40), limits })
  assert.equal((await handleSync({ ...base(), ip: '2.2.2.2', limits })).status, 200)
})
await it('too many requests in a minute get 429 with Retry-After', async () => {
  const limits = { rate: createLimiter({ windowMs: 60_000, max: 3 }), failures: createLimiter({ windowMs: 900_000, max: 10 }) }
  for (let i = 0; i < 3; i++) assert.equal((await handleSync({ ...base(), limits })).status, 200)
  const r = await handleSync({ ...base(), limits })
  assert.equal(r.status, 429); assert.ok(r.headers['Retry-After'])
})
await it('a missing key counts as a failure too', async () => {
  const limits = fresh()
  for (let i = 0; i < LOCKOUT_FAILURES; i++) await handleSync({ ...base(), authHeader: undefined, limits })
  assert.equal((await handleSync({ ...base(), limits })).status, 429)
})
await it('good requests never count toward the lock-out', async () => {
  const limits = fresh()
  for (let i = 0; i < LOCKOUT_FAILURES + 5; i++) await handleSync({ ...base(), limits })
  assert.equal(limits.failures.blocked('1.1.1.1').blocked, false)
})
await it('nothing but GET gets through, whatever the key', async () => {
  touched = 0
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
    const r = await handleSync({ ...base(), method, limits: fresh() })
    assert.equal(r.status, 405); assert.equal(r.headers.Allow, 'GET')
  }
  assert.equal(touched, 0)
})
await it('a repeated parameter cannot smuggle a second value past the checks', async () => {
  // the handler reduces repeats to the first value before handleSync sees them; an array that
  // slips through anyway is turned to text, so it fails the id check rather than reaching the query
  const r = await handleSync({ ...base(), resource: 'submissions', query: { cutoff: ['c1', '../x'] }, limits: fresh() })
  assert.equal(r.status, 400)
})
await it('a database failure never carries the key', async () => {
  const r = await handleSync({ ...base(), getDb: () => ({ runQuery: async () => { throw new Error('The database refused the request (403).') } }), limits: fresh() })
  assert.equal(r.status, 502); assert.ok(!JSON.stringify(r).includes(A))
})

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
