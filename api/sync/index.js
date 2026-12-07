/* eslint-env node */
// GET /api/sync — the front door. It tells whoever lands here what the API is, what
// it offers and how to log in, and whether the server has been set up for it yet.
// It sends no company data, so it needs no key.

import { describeApi } from '../_lib/sync.js'
import { parseServiceAccount } from '../_lib/firestore.js'
import { parseKeys, SECURITY_HEADERS } from '../_lib/security.js'

export default function handler(req, res) {
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value)
    if (req.method !== 'GET') {
        res.setHeader('Allow', 'GET')
        return res.status(405).json({ error: 'Read-only: only GET is allowed.' })
    }
    // "configured" says only yes or no — never how many keys, whose, or what is missing.
    const keysOk = !parseKeys({ SYNC_API_KEYS: process.env.SYNC_API_KEYS, SYNC_API_KEY: process.env.SYNC_API_KEY }).error
    const configured = keysOk && parseServiceAccount(process.env.FIREBASE_SERVICE_ACCOUNT).ok
    // TEMPORARY DIAGNOSTIC — to be removed. Shape only: lengths and counts, never values.
    const raw = String(process.env.SYNC_API_KEYS || '')
    const shape = { length: raw.length, colons: (raw.match(/:/g) || []).length, commas: (raw.match(/,/g) || []).length, spaces: (raw.match(/s/g) || []).length, quotes: (raw.match(/["']/g) || []).length, startsWithLabel: /^[A-Za-z0-9_-]+:/.test(raw) }
    const seen = Object.keys(process.env).filter(n => /sync|firebase/i.test(n)).sort().map(n => n + ' (' + String(process.env[n] || '').length + ' chars)')
    return res.status(200).json({ ...describeApi(configured), _debug: { shape, seen } })
}
