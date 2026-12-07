/* eslint-env node */
// The logic of the read-only sync API: who may call it, what they may ask for,
// and exactly which fields come back. It never touches the network itself — the
// database is handed in — so it is fully testable (tests/syncApi.test.mjs).
//
// READ ONLY, by design: nothing here can create, change or delete a record, and
// the service account it runs as should itself be read-only (the guide's Setup).
//
// The safety rules (keys, limits, parameters, audit) live in ./security.js.

import { parseKeys, matchKey, checkParams, auditEntry, RATE_PER_MINUTE, LOCKOUT_FAILURES, LOCKOUT_MINUTES } from './security.js'

export const MAX_RANGE_DAYS = 31
export const LOG_LIMIT = 20000
export const PH_OFFSET = '+08:00' // the company's day: Asia/Manila

const DATE = /^\d{4}-\d{2}-\d{2}$/

/** What the API says about itself at GET /api/sync, so nobody has to guess. */
export function describeApi(configured) {
    return {
        name: 'PUNX DTR sync API',
        readOnly: true,
        configured,
        auth: 'Send the key as a header:  Authorization: Bearer <key>. Never in the web address.',
        timezone: 'Dates are days in Asia/Manila (UTC+08:00). Timestamps in the data are UTC ISO-8601.',
        endpoints: {
            'GET /api/sync/cutoffs': 'Every cutoff period, newest first: id, startDate, endDate, submitBy.',
            'GET /api/sync/departments': 'Departments: id, name.',
            'GET /api/sync/users': 'Everyone: id, name, email, role, department, position, employment date, assigned senior, removed. Add ?includeRemoved=0 to leave out people who left.',
            'GET /api/sync/submissions?cutoff=<cutoffId>': 'Who submitted that cutoff and where it stands (pending / approved / rejected), plus OT hours snapshot and attachment count. Attachment files are not included.',
            'GET /api/sync/logs?from=YYYY-MM-DD&to=YYYY-MM-DD[&employeeId=<id>]': `Time entries (IN, OUT, OT_IN, OT_OUT) in that range, at most ${MAX_RANGE_DAYS} days at a time.`,
        },
        limits: {
            maxRangeDays: MAX_RANGE_DAYS,
            maxLogsPerCall: LOG_LIMIT,
            requestsPerMinute: RATE_PER_MINUTE,
            lockout: `${LOCKOUT_FAILURES} wrong keys in ${LOCKOUT_MINUTES} minutes locks that address out for ${LOCKOUT_MINUTES} minutes.`,
        },
    }
}

const pick = (obj, keys) => Object.fromEntries(keys.map(k => [k, obj[k] ?? null]))

const SHAPES = {
    cutoffs: (d) => pick(d, ['id', 'startDate', 'endDate', 'submitBy', 'createdAt']),
    departments: (d) => pick(d, ['id', 'name']),
    users: (d) => ({
        ...pick(d, ['id', 'name', 'email', 'role', 'departmentId', 'position', 'employmentDate', 'assignedSeniorId']),
        isSenior: d.isSenior === true,
        isManager: d.isManager === true,
        isDirector: d.isDirector === true,
        removed: d.removed === true,
    }),
    submissions: (d) => ({
        ...pick(d, ['id', 'userId', 'cutoffId', 'status', 'submittedAt', 'otStatus', 'otHours', 'offsetEarned']),
        links: d.links || [],
        attachmentCount: (d.attachments || []).length + (d.attachmentFiles || []).length, // the files themselves are never sent
    }),
    logs: (d) => pick(d, ['id', 'employeeId', 'type', 'timestamp', 'session', 'reason', 'otReason']),
}

const str = (v) => ({ stringValue: v })
const ts = (iso) => ({ timestampValue: iso })

/** Reads the range a logs request asks for, or says what is wrong with it. */
export function parseRange(query) {
    const { from, to } = query
    if (!DATE.test(from || '') || !DATE.test(to || '')) return { error: 'Give both from and to as YYYY-MM-DD.' }
    const start = new Date(`${from}T00:00:00.000${PH_OFFSET}`)
    const end = new Date(`${to}T23:59:59.999${PH_OFFSET}`)
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return { error: 'from or to is not a real date.' }
    if (end < start) return { error: 'to is before from.' }
    const days = Math.round((end - start) / 86400000)
    if (days > MAX_RANGE_DAYS) return { error: `That is ${days} days; the most for one call is ${MAX_RANGE_DAYS}. Ask for it in pieces.` }
    return { start: start.toISOString(), end: end.toISOString() }
}

/** The database query for a resource, or { error }. */
export function buildQuery(resource, query) {
    switch (resource) {
        case 'cutoffs':
            return { structuredQuery: { from: [{ collectionId: 'cutoffs' }], orderBy: [{ field: { fieldPath: 'createdAt' }, direction: 'DESCENDING' }], limit: 200 } }
        case 'departments':
            return { structuredQuery: { from: [{ collectionId: 'departments' }], limit: 500 } }
        case 'users':
            return { structuredQuery: { from: [{ collectionId: 'users' }], limit: 2000 } }
        case 'submissions': {
            if (!query.cutoff) return { error: 'Give the cutoff id: ?cutoff=<cutoffId> (get the ids from /api/sync/cutoffs).' }
            return { structuredQuery: { from: [{ collectionId: 'submissions' }], where: { fieldFilter: { field: { fieldPath: 'cutoffId' }, op: 'EQUAL', value: str(String(query.cutoff)) } }, limit: 2000 } }
        }
        case 'logs': {
            const range = parseRange(query)
            if (range.error) return { error: range.error }
            return {
                structuredQuery: {
                    from: [{ collectionId: 'logs' }],
                    where: { compositeFilter: { op: 'AND', filters: [
                        { fieldFilter: { field: { fieldPath: 'timestamp' }, op: 'GREATER_THAN_OR_EQUAL', value: ts(range.start) } },
                        { fieldFilter: { field: { fieldPath: 'timestamp' }, op: 'LESS_THAN_OR_EQUAL', value: ts(range.end) } },
                    ] } },
                    orderBy: [{ field: { fieldPath: 'timestamp' }, direction: 'ASCENDING' }],
                    limit: LOG_LIMIT + 1, // one over, so a cut-off result can be told from an exact one
                },
            }
        }
        default:
            return { error: `Unknown resource "${resource}". See GET /api/sync for the list.`, status: 404 }
    }
}

/**
 * The whole request. Returns { status, body, headers? }. In this order, and the
 * database is not touched until the last step:
 *   1 only GET        2 request ceiling        3 lock-out check        4 the server has keys
 *   5 no key in the address        6 the right, unexpired key        7 sensible parameters
 *
 *   method, resource, query, authHeader, ip   from the request
 *   env      { SYNC_API_KEYS, SYNC_API_KEY }
 *   getDb    () => { runQuery } | { error }   called only after every check has passed
 *   limits   { rate, failures }  limiters from security.createLimiter (omit to skip limiting)
 *   audit    (entry) => void     one entry per request; never contains a key or any data
 */
export async function handleSync({ method, resource, query = {}, authHeader, ip = 'unknown', env, getDb, limits = {}, audit = () => {}, now = () => new Date() }) {
    const log = (status, extra = {}) => audit(auditEntry({ now: now(), ip, resource, query, status, ...extra }))
    const reply = (status, body, headers) => ({ status, body, ...(headers ? { headers } : {}) })

    if (method !== 'GET') { log(405); return reply(405, { error: 'Read-only: only GET is allowed.' }, { Allow: 'GET' }) }

    if (limits.rate) {
        const r = limits.rate.hit(ip)
        if (!r.allowed) { log(429, { note: 'rate limit' }); return reply(429, { error: `Too many requests. Wait ${r.retryAfter} seconds.` }, { 'Retry-After': String(r.retryAfter) }) }
    }
    if (limits.failures) {
        const l = limits.failures.blocked(ip)
        if (l.blocked) { log(429, { note: 'locked out' }); return reply(429, { error: `Too many wrong keys from this address. Try again in ${Math.ceil(l.retryAfter / 60)} minutes.` }, { 'Retry-After': String(l.retryAfter) }) }
    }

    const config = parseKeys(env)
    if (config.error) { log(503, { note: 'not configured' }); return reply(503, { error: `The sync API is not set up yet. ${config.error}` }) }

    const keyInUrl = checkParams(resource, query)
    if (keyInUrl && /Never put the key/.test(keyInUrl.error)) { log(400, { note: 'key in address' }); return reply(400, { error: keyInUrl.error }) }

    const given = /^Bearer\s+(.+)$/i.exec(authHeader || '')?.[1]
    if (!given) {
        if (limits.failures) limits.failures.hit(ip)
        log(401, { note: 'no key' })
        return reply(401, { error: 'Missing key. Send: Authorization: Bearer <key>' })
    }
    const who = matchKey(given, config.keys, now())
    if (!who.ok) {
        if (limits.failures) limits.failures.hit(ip)
        log(401, { label: who.label || null, note: who.reason })
        return reply(401, { error: who.reason === 'expired' ? `The key for "${who.label}" has expired. Ask for a new one.` : 'That key is not valid.' })
    }

    const built = buildQuery(resource, query)
    if (built.error && built.status === 404) { log(404, { label: who.label }); return reply(404, { error: built.error }) }
    const bad = checkParams(resource, query) || (built.error ? { status: 400, error: built.error } : null)
    if (bad) { log(bad.status, { label: who.label }); return reply(bad.status, { error: bad.error }) }

    const db = getDb()
    if (db.error) { log(503, { label: who.label, note: 'database not configured' }); return reply(503, { error: db.error }) }

    try {
        let rows = await db.runQuery(built.structuredQuery)
        let truncated = false
        if (resource === 'logs') {
            if (rows.length > LOG_LIMIT) { rows = rows.slice(0, LOG_LIMIT); truncated = true }
            if (query.employeeId) rows = rows.filter(r => r.employeeId === query.employeeId)
        }
        if (resource === 'users' && String(query.includeRemoved) === '0') rows = rows.filter(r => r.removed !== true)
        const data = rows.map(SHAPES[resource])
        log(200, { label: who.label, count: data.length, note: truncated ? 'truncated' : null })
        return reply(200, { resource, count: data.length, truncated, generatedAt: now().toISOString(), data })
    } catch (error) {
        // The reason is safe to show (it never contains a key); the details stay in the server log.
        console.error('sync api failure', error)
        log(502, { label: who.label, note: 'database error' })
        return reply(502, { error: error.message || 'The database could not be read.' })
    }
}
