/* eslint-env node */
// A tiny, read-only Firestore client for the sync API (api/sync). It talks to
// Firestore's REST endpoint with a service-account login, so it needs no extra
// package: signing the login is a few lines of Node's own crypto.
//
// The folder name starts with an underscore on purpose — Vercel does not turn
// `_lib` into a public web address.

import crypto from 'node:crypto'

const TOKEN_URL = 'https://oauth2.googleapis.com/token'
const SCOPE = 'https://www.googleapis.com/auth/datastore'

const b64url = (input) => Buffer.from(input).toString('base64url')

/**
 * Parses the service-account JSON kept in the FIREBASE_SERVICE_ACCOUNT setting.
 * Returns { ok: true, account } or { ok: false, message } — never throws, and the
 * message never contains the key.
 */
export function parseServiceAccount(raw) {
    if (!raw || !String(raw).trim()) return { ok: false, message: 'FIREBASE_SERVICE_ACCOUNT is not set on the server.' }
    let account
    try {
        account = JSON.parse(raw)
    } catch {
        return { ok: false, message: 'FIREBASE_SERVICE_ACCOUNT is not valid JSON. Paste the whole key file as it was downloaded.' }
    }
    if (!account.client_email || !account.private_key || !account.project_id) {
        return { ok: false, message: 'FIREBASE_SERVICE_ACCOUNT is missing client_email, private_key or project_id.' }
    }
    return { ok: true, account }
}

/** Firestore's typed value ({ stringValue: 'x' }, { integerValue: '3' }, …) as a plain JS value. */
export function decodeValue(v) {
    if (v == null) return null
    if ('nullValue' in v) return null
    if ('stringValue' in v) return v.stringValue
    if ('booleanValue' in v) return v.booleanValue
    if ('integerValue' in v) return Number(v.integerValue)
    if ('doubleValue' in v) return v.doubleValue
    if ('timestampValue' in v) return v.timestampValue // already an ISO-8601 string
    if ('referenceValue' in v) return v.referenceValue
    if ('arrayValue' in v) return (v.arrayValue.values || []).map(decodeValue)
    if ('mapValue' in v) return decodeFields(v.mapValue.fields)
    if ('geoPointValue' in v) return v.geoPointValue
    if ('bytesValue' in v) return v.bytesValue
    return null
}

export function decodeFields(fields = {}) {
    const out = {}
    for (const [key, value] of Object.entries(fields)) out[key] = decodeValue(value)
    return out
}

/** A Firestore document as { id, ...fields }. */
export function decodeDocument(doc) {
    return { id: doc.name.split('/').pop(), ...decodeFields(doc.fields) }
}

/**
 * A read-only database handle.
 *   serviceAccount  the parsed account (parseServiceAccount)
 *   fetchImpl       injectable so the tests never touch the network
 * Returns { runQuery(structuredQuery) -> [{ id, ...fields }] }.
 */
export function createDb({ serviceAccount, fetchImpl = fetch, now = () => Date.now() }) {
    let cached = null // { token, expiresAt }

    async function accessToken() {
        if (cached && cached.expiresAt - 60_000 > now()) return cached.token
        const iat = Math.floor(now() / 1000)
        const claims = { iss: serviceAccount.client_email, scope: SCOPE, aud: TOKEN_URL, iat, exp: iat + 3600 }
        const unsigned = `${b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${b64url(JSON.stringify(claims))}`
        const signature = crypto.createSign('RSA-SHA256').update(unsigned).sign(serviceAccount.private_key).toString('base64url')

        const res = await fetchImpl(TOKEN_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${signature}` }),
        })
        if (!res.ok) throw new Error(`Could not sign in to Google (${res.status}). Check the service account key.`)
        const data = await res.json()
        cached = { token: data.access_token, expiresAt: now() + (data.expires_in || 3600) * 1000 }
        return cached.token
    }

    return {
        async runQuery(structuredQuery) {
            const token = await accessToken()
            const url = `https://firestore.googleapis.com/v1/projects/${serviceAccount.project_id}/databases/(default)/documents:runQuery`
            const res = await fetchImpl(url, {
                method: 'POST',
                headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({ structuredQuery }),
            })
            if (!res.ok) throw new Error(`The database refused the request (${res.status}).`)
            const rows = await res.json()
            // An empty result comes back as a single row with only a readTime.
            return rows.filter(r => r.document).map(r => decodeDocument(r.document))
        },
    }
}
