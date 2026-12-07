/* eslint-env node */
// GET /api/sync/<resource> — cutoffs, departments, users, submissions, logs.
// All the rules live in ../_lib/sync.js and ../_lib/security.js; this file only
// connects them to the server.

import { handleSync } from '../_lib/sync.js'
import { createDb, parseServiceAccount } from '../_lib/firestore.js'
import { createLimiter, clientIp, SECURITY_HEADERS, RATE_PER_MINUTE, LOCKOUT_FAILURES, LOCKOUT_MINUTES } from '../_lib/security.js'

let db = null // kept between calls on a warm server, so the database login is reused

function getDb() {
    if (db) return db
    const parsed = parseServiceAccount(process.env.FIREBASE_SERVICE_ACCOUNT)
    if (!parsed.ok) return { error: parsed.message }
    db = createDb({ serviceAccount: parsed.account })
    return db
}

// Also kept between calls on a warm server: a brake on a script hammering the API, and a
// lock-out after repeated wrong keys. (Per running copy — see the guide for the hard ceiling.)
const limits = {
    rate: createLimiter({ windowMs: 60_000, max: RATE_PER_MINUTE }),
    failures: createLimiter({ windowMs: LOCKOUT_MINUTES * 60_000, max: LOCKOUT_FAILURES }),
}

const first = (v) => (Array.isArray(v) ? v[0] : v)

export default async function handler(req, res) {
    // Repeated parameters (?a=1&a=2) are reduced to the first, so one can't smuggle another past a check.
    const query = Object.fromEntries(Object.entries(req.query || {}).map(([k, v]) => [k, first(v)]))
    const { resource } = query
    delete query.resource

    const out = await handleSync({
        method: req.method,
        resource,
        query,
        authHeader: req.headers.authorization,
        ip: clientIp(req.headers),
        env: { SYNC_API_KEYS: process.env.SYNC_API_KEYS, SYNC_API_KEY: process.env.SYNC_API_KEY },
        getDb,
        limits,
        audit: (entry) => console.log(JSON.stringify(entry)), // lands in Vercel's logs: who, what, result — never a key or any data
    })

    for (const [name, value] of Object.entries({ ...SECURITY_HEADERS, ...(out.headers || {}) })) res.setHeader(name, value)
    return res.status(out.status).json(out.body)
}
