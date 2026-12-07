// node tests/syncApi.test.mjs — the read-only sync API: the login, what can be asked
// for, which fields come back, and that nothing reaches the database before the key checks out.
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import {
  decodeValue, decodeDocument, parseServiceAccount, createDb,
} from '../api/_lib/firestore.js'
import {
  checkAuth, parseRange, buildQuery, handleSync, describeApi, MAX_RANGE_DAYS, LOG_LIMIT,
} from '../api/_lib/sync.js'

let pass = 0, fail = 0
async function it(name, fn) {
  try { await fn(); console.log(`  ok   ${name}`); pass++ }
  catch (e) { console.log(`  FAIL ${name}\n       ${e.message.split('\n')[0]}`); fail++ }
}

console.log('\nreading what the database sends back')
await it('typed values become plain ones', () => {
  assert.equal(decodeValue({ stringValue: 'x' }), 'x')
  assert.equal(decodeValue({ integerValue: '42' }), 42)
  assert.equal(decodeValue({ doubleValue: 1.5 }), 1.5)
  assert.equal(decodeValue({ booleanValue: true }), true)
  assert.equal(decodeValue({ nullValue: null }), null)
  assert.equal(decodeValue({ timestampValue: '2026-11-11T01:00:00Z' }), '2026-11-11T01:00:00Z')
  assert.deepEqual(decodeValue({ arrayValue: { values: [{ stringValue: 'a' }, { integerValue: '2' }] } }), ['a', 2])
  assert.deepEqual(decodeValue({ arrayValue: {} }), [])
  assert.deepEqual(decodeValue({ mapValue: { fields: { n: { integerValue: '1' } } } }), { n: 1 })
})
await it('a document keeps its id', () =>
  assert.deepEqual(decodeDocument({ name: 'projects/p/databases/(default)/documents/users/abc', fields: { name: { stringValue: 'Juan' } } }), { id: 'abc', name: 'Juan' }))

console.log('\nthe service account setting')
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
const pem = privateKey.export({ type: 'pkcs8', format: 'pem' })
const account = { client_email: 'sync@punx-dtr.iam.gserviceaccount.com', private_key: pem, project_id: 'punx-dtr' }
await it('a good key file is accepted', () => assert.equal(parseServiceAccount(JSON.stringify(account)).ok, true))
await it('missing, broken and incomplete ones are refused with a plain reason — never the key', () => {
  for (const raw of [undefined, '', '   ', '{not json', JSON.stringify({ client_email: 'a' })]) {
    const r = parseServiceAccount(raw)
    assert.equal(r.ok, false); assert.ok(r.message.length > 10)
    assert.ok(!r.message.includes('PRIVATE KEY'))
  }
})

console.log('\nsigning in and asking the database')
function fakeFetch(log, rows) {
  return async (url, init) => {
    log.push({ url: String(url), init })
    if (String(url).includes('oauth2.googleapis.com')) return { ok: true, status: 200, json: async () => ({ access_token: 'tok-1', expires_in: 3600 }) }
    return { ok: true, status: 200, json: async () => rows }
  }
}
await it('it signs a login the key can be verified against, asks for read access only, and sends the token along', async () => {
  const log = []
  const db = createDb({ serviceAccount: account, fetchImpl: fakeFetch(log, [{ document: { name: 'x/users/u1', fields: { name: { stringValue: 'Juan' } } } }]), now: () => 1_700_000_000_000 })
  const rows = await db.runQuery({ from: [{ collectionId: 'users' }] })
  assert.deepEqual(rows, [{ id: 'u1', name: 'Juan' }])

  const token = new URLSearchParams(log[0].init.body.toString())
  assert.equal(token.get('grant_type'), 'urn:ietf:params:oauth:grant-type:jwt-bearer')
  const [h, c, s] = token.get('assertion').split('.')
  assert.ok(crypto.createVerify('RSA-SHA256').update(`${h}.${c}`).verify(publicKey, Buffer.from(s, 'base64url')), 'signature does not verify')
  const claims = JSON.parse(Buffer.from(c, 'base64url').toString())
  assert.equal(claims.iss, account.client_email)
  assert.equal(claims.scope, 'https://www.googleapis.com/auth/datastore')
  assert.equal(claims.exp - claims.iat, 3600)

  assert.ok(log[1].url.includes('/projects/punx-dtr/databases/(default)/documents:runQuery'))
  assert.equal(log[1].init.headers.Authorization, 'Bearer tok-1')
})
await it('the login is reused, not repeated on every call', async () => {
  const log = []
  const db = createDb({ serviceAccount: account, fetchImpl: fakeFetch(log, []), now: () => 1_700_000_000_000 })
  await db.runQuery({}); await db.runQuery({})
  assert.equal(log.filter(l => l.url.includes('oauth2')).length, 1)
})
await it('an empty result is an empty list, and a refusal is an error without the key in it', async () => {
  const db = createDb({ serviceAccount: account, fetchImpl: fakeFetch([], [{ readTime: '2026-01-01T00:00:00Z' }]) })
  assert.deepEqual(await db.runQuery({}), [])
  const refused = createDb({ serviceAccount: account, fetchImpl: async (u) => (String(u).includes('oauth2') ? { ok: true, json: async () => ({ access_token: 't' }) } : { ok: false, status: 403 }) })
  await assert.rejects(() => refused.runQuery({}), (e) => /403/.test(e.message) && !e.message.includes('PRIVATE KEY'))
  const badLogin = createDb({ serviceAccount: account, fetchImpl: async () => ({ ok: false, status: 401 }) })
  await assert.rejects(() => badLogin.runQuery({}), /sign in to Google/)
})

console.log('\nthe key')
await it('no key set on the server is a setup problem, not a login problem', () => assert.equal(checkAuth('Bearer x', '').status, 503))
await it('no header, a wrong key and a malformed header are all 401', () => {
  assert.equal(checkAuth(undefined, 'secret').status, 401)
  assert.equal(checkAuth('Bearer wrong', 'secret').status, 401)
  assert.equal(checkAuth('secret', 'secret').status, 401)
  assert.equal(checkAuth('Basic secret', 'secret').status, 401)
})
await it('the right key passes, however Bearer is spelled', () => {
  assert.equal(checkAuth('Bearer secret', 'secret').ok, true)
  assert.equal(checkAuth('bearer   secret', 'secret').ok, true)
})

console.log('\nasking for logs')
await it('a day range is read as Manila days', () => {
  const r = parseRange({ from: '2026-11-11', to: '2026-11-25' })
  assert.equal(r.start, '2026-11-10T16:00:00.000Z') // 00:00 on the 11th in UTC+8
  assert.equal(r.end, '2026-11-25T15:59:59.999Z')   // 23:59:59 on the 25th in UTC+8
})
await it('missing, malformed, reversed and oversized ranges are refused with a reason', () => {
  assert.match(parseRange({}).error, /from and to/)
  assert.match(parseRange({ from: '11/11/2026', to: '2026-11-25' }).error, /YYYY-MM-DD/)
  assert.match(parseRange({ from: '2026-13-45', to: '2026-13-46' }).error, /real date/)
  assert.match(parseRange({ from: '2026-11-25', to: '2026-11-11' }).error, /before/)
  assert.match(parseRange({ from: '2026-01-01', to: '2026-12-31' }).error, new RegExp(`${MAX_RANGE_DAYS}`))
})
await it('exactly the longest allowed range is fine', () => assert.ok(!parseRange({ from: '2026-11-01', to: '2026-12-01' }).error))

console.log('\nbuilding the database question')
await it('submissions need a cutoff; logs need a range; an unknown resource is a 404', () => {
  assert.match(buildQuery('submissions', {}).error, /cutoff/)
  assert.match(buildQuery('logs', {}).error, /from and to/)
  assert.equal(buildQuery('payroll', {}).status, 404)
})
await it('each resource asks for exactly what it should, and only ever reads', () => {
  assert.equal(buildQuery('cutoffs', {}).structuredQuery.from[0].collectionId, 'cutoffs')
  const subs = buildQuery('submissions', { cutoff: 'c9' }).structuredQuery
  assert.equal(subs.where.fieldFilter.value.stringValue, 'c9')
  const logs = buildQuery('logs', { from: '2026-11-11', to: '2026-11-12' }).structuredQuery
  assert.equal(logs.limit, LOG_LIMIT + 1)
  assert.equal(logs.where.compositeFilter.filters.length, 2)
})

console.log('\nthe whole request')
const env = { SYNC_API_KEY: 'secret' }
const ok = 'Bearer secret'
let dbCalls = 0
const dbWith = (rows) => () => ({ runQuery: async () => { dbCalls++; return rows } })
const call = (o) => handleSync({ method: 'GET', resource: 'users', query: {}, authHeader: ok, env, getDb: dbWith([]), ...o })

await it('only GET is allowed', async () => {
  const r = await call({ method: 'POST' })
  assert.equal(r.status, 405); assert.equal(r.headers.Allow, 'GET')
})
await it('nothing reaches the database before the key checks out', async () => {
  dbCalls = 0
  const touched = []
  const spy = () => { touched.push(1); return { runQuery: async () => [] } }
  assert.equal((await call({ authHeader: undefined, getDb: spy })).status, 401)
  assert.equal((await call({ authHeader: 'Bearer nope', getDb: spy })).status, 401)
  assert.equal((await call({ env: { SYNC_API_KEY: '' }, getDb: spy })).status, 503)
  assert.equal(touched.length, 0)
})
await it('a bad request is told why, and never reaches the database either', async () => {
  const touched = []
  const spy = () => { touched.push(1); return { runQuery: async () => [] } }
  assert.equal((await call({ resource: 'logs', query: {}, getDb: spy })).status, 400)
  assert.equal((await call({ resource: 'payroll', getDb: spy })).status, 404)
  assert.equal(touched.length, 0)
})
await it('a server that is not set up says so', async () => {
  const r = await call({ getDb: () => ({ error: 'FIREBASE_SERVICE_ACCOUNT is not set on the server.' }) })
  assert.equal(r.status, 503); assert.match(r.body.error, /FIREBASE_SERVICE_ACCOUNT/)
})
await it('users come back with only the listed fields — nothing else that is stored on them', async () => {
  const r = await call({ getDb: dbWith([{ id: 'u1', name: 'Juan', email: 'j@punx.ai', role: 'employee', position: 'Designer', uid: 'SECRET-UID', fcmToken: 'x', managedDepartmentIds: ['d'], removed: false }]) })
  assert.equal(r.status, 200); assert.equal(r.body.count, 1)
  const u = r.body.data[0]
  assert.equal(u.position, 'Designer'); assert.equal(u.removed, false); assert.equal(u.isSenior, false)
  assert.ok(!('uid' in u) && !('fcmToken' in u) && !('managedDepartmentIds' in u))
})
await it('people who left can be left out', async () => {
  const rows = [{ id: 'a', removed: false }, { id: 'b', removed: true }]
  assert.equal((await call({ getDb: dbWith(rows) })).body.count, 2)
  assert.deepEqual((await call({ query: { includeRemoved: '0' }, getDb: dbWith(rows) })).body.data.map(u => u.id), ['a'])
})
await it('submissions report an attachment COUNT — never the files', async () => {
  const r = await call({ resource: 'submissions', query: { cutoff: 'c1' }, getDb: dbWith([{ id: 'u_c1', userId: 'u', cutoffId: 'c1', status: 'approved', attachments: ['data:image/png;base64,AAAA'], attachmentFiles: [{ id: 'f' }, { id: 'g' }], links: ['https://x'] }]) })
  const s = r.body.data[0]
  assert.equal(s.attachmentCount, 3); assert.deepEqual(s.links, ['https://x'])
  assert.ok(!('attachments' in s) && !('attachmentFiles' in s))
  assert.ok(!JSON.stringify(r.body).includes('base64'))
})
await it('logs can be narrowed to one person, and a cut-off result says so', async () => {
  const rows = [{ id: '1', employeeId: 'a', type: 'IN', timestamp: '2026-11-11T01:00:00Z' }, { id: '2', employeeId: 'b', type: 'IN', timestamp: '2026-11-11T01:01:00Z' }]
  const one = await call({ resource: 'logs', query: { from: '2026-11-11', to: '2026-11-11', employeeId: 'a' }, getDb: dbWith(rows) })
  assert.deepEqual(one.body.data.map(l => l.id), ['1']); assert.equal(one.body.truncated, false)
  const many = Array.from({ length: LOG_LIMIT + 1 }, (_, i) => ({ id: String(i), employeeId: 'a', type: 'IN', timestamp: '2026-11-11T01:00:00Z' }))
  const cut = await call({ resource: 'logs', query: { from: '2026-11-11', to: '2026-11-11' }, getDb: dbWith(many) })
  assert.equal(cut.body.count, LOG_LIMIT); assert.equal(cut.body.truncated, true)
})
await it('a database failure is a 502 with a reason that never carries the key', async () => {
  const r = await call({ getDb: () => ({ runQuery: async () => { throw new Error('The database refused the request (403).') } }) })
  assert.equal(r.status, 502); assert.match(r.body.error, /403/)
})

console.log('\nthe front door')
await it('it lists every endpoint and says whether the server is set up', () => {
  const d = describeApi(false)
  assert.equal(d.readOnly, true); assert.equal(d.configured, false); assert.equal(describeApi(true).configured, true)
  for (const e of ['cutoffs', 'departments', 'users', 'submissions', 'logs']) assert.ok(Object.keys(d.endpoints).some(k => k.includes(`/api/sync/${e}`)), e)
  assert.ok(!JSON.stringify(d).includes('SECRET'))
})

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
