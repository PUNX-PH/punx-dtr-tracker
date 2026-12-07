/* eslint-env node */
// GET /api/sync/<resource> — cutoffs, departments, users, submissions, logs.
// All the rules live in ../_lib/sync.js; this file only connects it to the server.

import { handleSync } from '../_lib/sync.js'
import { createDb, parseServiceAccount } from '../_lib/firestore.js'

let db = null // kept between calls on a warm server, so the login is reused

function getDb() {
    if (db) return db
    const parsed = parseServiceAccount(process.env.FIREBASE_SERVICE_ACCOUNT)
    if (!parsed.ok) return { error: parsed.message }
    db = createDb({ serviceAccount: parsed.account })
    return db
}

const first = (v) => (Array.isArray(v) ? v[0] : v)

export default async function handler(req, res) {
    const query = Object.fromEntries(Object.entries(req.query || {}).map(([k, v]) => [k, first(v)]))
    const { resource } = query
    delete query.resource

    const out = await handleSync({
        method: req.method,
        resource,
        query,
        authHeader: req.headers.authorization,
        env: { SYNC_API_KEY: process.env.SYNC_API_KEY },
        getDb,
    })

    res.setHeader('Cache-Control', 'no-store')
    for (const [name, value] of Object.entries(out.headers || {})) res.setHeader(name, value)
    return res.status(out.status).json(out.body)
}
