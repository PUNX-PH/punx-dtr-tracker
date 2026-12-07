/* eslint-env node */
// The safety rules around the sync API, kept apart from what the API does so each can
// be read — and tested — on its own (tests/syncSecurity.test.mjs).
//
//   keys        one or more, each with a label (who has it) and an optional last day;
//               at least 32 characters; compared without leaking how close a guess was
//   limits      a ceiling on requests, and a lock-out after repeated wrong keys
//   headers     what every answer carries so browsers and proxies never keep or reuse it
//   audit       one log line per request: who (the label), what, the result — never the key
//   parameters  anything unexpected is refused, and a key in the web address is refused

import crypto from 'node:crypto'

export const MIN_KEY_LENGTH = 32
export const RATE_PER_MINUTE = 60
export const LOCKOUT_FAILURES = 10
export const LOCKOUT_MINUTES = 15

const LABEL = /^[A-Za-z0-9_-]{1,32}$/
const DAY = /^\d{4}-\d{2}-\d{2}$/
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/

const sha = (v) => crypto.createHash('sha256').update(String(v)).digest()

// ---------------------------------------------------------------- keys

/**
 * Reads the keys from the server's settings.
 *   SYNC_API_KEYS  "label:key" or "label:key:YYYY-MM-DD", separated by commas.
 *                  label = who it was given to; the date = its last good day.
 *                  e.g.  senior:9f2c…:2027-06-30,payroll:41ab…
 *   SYNC_API_KEY   one plain key (the original setting) — it still works, as "default".
 * Returns { keys: [{ label, expires: Date|null, hash }], error }. The error names the
 * label that is wrong and never repeats a key.
 */
export function parseKeys(env) {
    const keys = []
    const problems = []
    const add = (label, key, expiry) => {
        if (!LABEL.test(label)) return problems.push(`"${String(label).slice(0, 20)}" is not a valid label (letters, numbers, - and _ only, up to 32).`)
        if (!key || key.length < MIN_KEY_LENGTH) return problems.push(`The key for "${label}" is too short: at least ${MIN_KEY_LENGTH} characters.`)
        let expires = null
        if (expiry) {
            const when = new Date(`${expiry}T23:59:59.999+08:00`)
            if (!DAY.test(expiry) || Number.isNaN(when.getTime())) return problems.push(`The end date for "${label}" must look like 2027-06-30.`)
            expires = when
        }
        keys.push({ label, expires, hash: sha(key) })
    }

    const many = String(env.SYNC_API_KEYS || '').trim()
    if (many) {
        for (const part of many.split(',').map(s => s.trim()).filter(Boolean)) {
            const bits = part.split(':')
            if (bits.length < 2 || bits.length > 3) problems.push('Each entry in SYNC_API_KEYS must look like label:key or label:key:2027-06-30.')
            else add(bits[0], bits[1], bits[2])
        }
    }
    const one = String(env.SYNC_API_KEY || '').trim()
    if (one) add('default', one, null)

    if (keys.length === 0 && problems.length === 0) problems.push('No key is set on the server: add SYNC_API_KEYS (or SYNC_API_KEY) in Vercel.')
    return { keys, error: problems.length ? problems.join(' ') : null }
}

/**
 * Which key, if any, was given. Every key is compared (no early exit), so the time taken
 * says nothing about which one was close.
 * Returns { ok: true, label } or { ok: false, reason: 'invalid' | 'expired', label? }.
 */
export function matchKey(given, keys, now = new Date()) {
    const probe = sha(given)
    let found = null
    for (const k of keys) if (crypto.timingSafeEqual(probe, k.hash)) found = k
    if (!found) return { ok: false, reason: 'invalid' }
    if (found.expires && now > found.expires) return { ok: false, reason: 'expired', label: found.label }
    return { ok: true, label: found.label }
}

// ---------------------------------------------------------------- limits

/**
 * Counts events per id inside a sliding window. Held in memory, so on a serverless host
 * it is per running copy — a real brake on a script hammering the API, not a guarantee
 * (SYNC_API.md → add a Vercel Firewall rate limit for a hard ceiling).
 */
export function createLimiter({ windowMs, max, now = () => Date.now() }) {
    const hits = new Map()
    const recent = (id, t) => (hits.get(id) || []).filter(x => t - x < windowMs)
    const prune = (t) => {
        if (hits.size < 5000) return
        for (const [id, arr] of hits) if (!arr.some(x => t - x < windowMs)) hits.delete(id)
    }
    return {
        /** Count one event. { allowed, retryAfter (seconds) } */
        hit(id) {
            const t = now(); prune(t)
            const arr = recent(id, t)
            if (arr.length >= max) { hits.set(id, arr); return { allowed: false, retryAfter: Math.max(1, Math.ceil((arr[0] + windowMs - t) / 1000)) } }
            arr.push(t); hits.set(id, arr)
            return { allowed: true, retryAfter: 0 }
        },
        /** Is this id already at the ceiling? Counts nothing. */
        blocked(id) {
            const t = now(); const arr = recent(id, t)
            return arr.length >= max ? { blocked: true, retryAfter: Math.max(1, Math.ceil((arr[0] + windowMs - t) / 1000)) } : { blocked: false, retryAfter: 0 }
        },
    }
}

/** Who is asking. Vercel sets these itself, so a caller cannot make one up. */
export function clientIp(headers = {}) {
    const h = (n) => String(headers[n] || '').split(',')[0].trim()
    return h('x-vercel-forwarded-for') || h('x-real-ip') || h('x-forwarded-for') || 'unknown'
}

// ---------------------------------------------------------------- headers

/** Sent with every answer. The data is private: nothing may keep it, frame it or sniff it. */
export const SECURITY_HEADERS = {
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
    'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'X-Robots-Tag': 'noindex, nofollow',
}

// ---------------------------------------------------------------- parameters

/** Allowed parameters per resource. Anything else is refused, so a typo can't quietly ask for the wrong thing. */
export const ALLOWED_PARAMS = {
    cutoffs: [],
    departments: [],
    users: ['includeRemoved'],
    submissions: ['cutoff'],
    logs: ['from', 'to', 'employeeId'],
}

const KEY_LIKE = /^(key|api_?key|apikey|token|access_?token|secret|auth|authorization|password)$/i

/**
 * Checks the web address's parameters. Returns null when fine, else { status, error }.
 * A key in the address is refused outright: addresses end up in logs, browser history and
 * screenshots, which is exactly where a key must never be.
 */
export function checkParams(resource, query) {
    const names = Object.keys(query)
    if (names.some(n => KEY_LIKE.test(n))) {
        return { status: 400, error: 'Never put the key in the web address. Send it in the header: Authorization: Bearer <key>.' }
    }
    const allowed = ALLOWED_PARAMS[resource]
    if (!allowed) return null // an unknown resource is reported as a 404 by the caller
    const extra = names.filter(n => !allowed.includes(n))
    if (extra.length) return { status: 400, error: `Unknown parameter${extra.length > 1 ? 's' : ''}: ${extra.join(', ')}. ${allowed.length ? `This one takes: ${allowed.join(', ')}.` : 'This one takes none.'}` }
    for (const n of ['cutoff', 'employeeId']) {
        if (n in query && !SAFE_ID.test(String(query[n]))) return { status: 400, error: `${n} is not a valid id.` }
    }
    if ('includeRemoved' in query && !['0', '1'].includes(String(query.includeRemoved))) return { status: 400, error: 'includeRemoved must be 0 or 1.' }
    return null
}

// ---------------------------------------------------------------- audit

/**
 * One log line per request. Who (the key's label), what, and how it went — never the key,
 * never a parameter's value, never any of the data.
 */
export function auditEntry({ now = new Date(), label = null, ip = 'unknown', resource = null, query = {}, status, count = null, note = null }) {
    return { type: 'sync_api', at: now.toISOString(), label, ip, resource, params: Object.keys(query).sort(), status, count, note }
}
