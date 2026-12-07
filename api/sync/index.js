/* eslint-env node */
// GET /api/sync — the front door. It tells whoever lands here what the API is, what
// it offers and how to log in, and whether the server has been set up for it yet.
// It sends no company data, so it needs no key.

import { describeApi } from '../_lib/sync.js'
import { parseServiceAccount } from '../_lib/firestore.js'

export default function handler(req, res) {
    res.setHeader('Cache-Control', 'no-store')
    if (req.method !== 'GET') {
        res.setHeader('Allow', 'GET')
        return res.status(405).json({ error: 'Read-only: only GET is allowed.' })
    }
    const configured = Boolean(process.env.SYNC_API_KEY) && parseServiceAccount(process.env.FIREBASE_SERVICE_ACCOUNT).ok
    return res.status(200).json(describeApi(configured))
}
