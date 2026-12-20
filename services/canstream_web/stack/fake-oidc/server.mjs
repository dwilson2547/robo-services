// A stand-in for authentik's phone-gateway provider, for the real-stack tests only: the
// authorization-code flow with PKCE (S256), refresh with rotation (a used refresh token is
// gone, as authentik does), revocation, JWKS and userinfo. No login screen: /authorize signs
// in as the current test user straight away. Node built-ins only.
import crypto from 'node:crypto'
import http from 'node:http'

const PORT = Number(process.env.PORT || 9400)
const ISSUER = process.env.ISSUER || `http://localhost:${PORT}/`
const AUDIENCE = process.env.AUDIENCE || 'phone-gateway'
const CLIENT_ID = process.env.CLIENT_ID || 'phone-gateway'
const ACCESS_TTL_S = Number(process.env.ACCESS_TTL_S || 60)
const REDIRECTS = (process.env.REDIRECT_URIS || 'http://localhost:8088/callback').split(',')
const ORIGINS = new Set(REDIRECTS.map((u) => new URL(u).origin))

const USERS = {
  driver: { sub: 'stack-sub-1', email: 'driver@example.com', name: 'Test Driver' },
  other: { sub: 'stack-sub-2', email: 'other@example.com', name: 'Other Driver' },
}
let current = 'driver'

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
const KID = 'stack-1'
const JWK = { ...publicKey.export({ format: 'jwk' }), kid: KID, use: 'sig', alg: 'RS256' }

const codes = new Map() // code -> { challenge, redirectUri, user }
const refreshTokens = new Map() // refresh token -> user
const counts = { authorize: 0, code: 0, refresh: 0, refreshRejected: 0, revoke: 0 }

const b64url = (b) => Buffer.from(b).toString('base64url')

function jwt(claims) {
  const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: KID }))
  const body = b64url(JSON.stringify(claims))
  const sig = crypto.sign('RSA-SHA256', Buffer.from(`${head}.${body}`), privateKey)
  return `${head}.${body}.${b64url(sig)}`
}

function issue(user) {
  const now = Math.floor(Date.now() / 1000)
  const refresh = b64url(crypto.randomBytes(24))
  refreshTokens.set(refresh, user)
  return {
    access_token: jwt({ iss: ISSUER, aud: AUDIENCE, sub: user.sub, iat: now, exp: now + ACCESS_TTL_S }),
    token_type: 'Bearer',
    expires_in: ACCESS_TTL_S,
    refresh_token: refresh,
    id_token: jwt({ iss: ISSUER, aud: AUDIENCE, sub: user.sub, iat: now, exp: now + 300, email: user.email, name: user.name }),
  }
}

function send(req, res, status, body, headers = {}, cors = true) {
  const origin = req.headers.origin
  if (cors && origin && ORIGINS.has(origin)) {
    headers['Access-Control-Allow-Origin'] = origin
    headers['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS'
    headers['Access-Control-Allow-Headers'] = 'Content-Type, Authorization'
  }
  if (body !== undefined && typeof body !== 'string') {
    body = JSON.stringify(body)
    headers['Content-Type'] = 'application/json'
  }
  res.writeHead(status, headers)
  res.end(body)
}

async function form(req) {
  let data = ''
  for await (const chunk of req) data += chunk
  return new URLSearchParams(data)
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, ISSUER)
  const path = url.pathname.replace(/\/+$/, '') || '/'
  if (req.method === 'OPTIONS') return send(req, res, 204)

  if (path === '/authorize' && req.method === 'GET') {
    const q = url.searchParams
    const redirect = q.get('redirect_uri')
    if (q.get('client_id') !== CLIENT_ID || !REDIRECTS.includes(redirect)) {
      return send(req, res, 400, 'unknown client or redirect')
    }
    if (q.get('response_type') !== 'code' || q.get('code_challenge_method') !== 'S256' || !q.get('code_challenge')) {
      return send(req, res, 400, 'code flow with S256 PKCE only')
    }
    counts.authorize++
    const code = b64url(crypto.randomBytes(16))
    codes.set(code, { challenge: q.get('code_challenge'), redirectUri: redirect, user: USERS[current] })
    const back = new URL(redirect)
    back.searchParams.set('code', code)
    back.searchParams.set('state', q.get('state') || '')
    return send(req, res, 302, undefined, { Location: back.toString() })
  }

  if (path === '/token' && req.method === 'POST') {
    const f = await form(req)
    if (f.get('client_id') !== CLIENT_ID) return send(req, res, 401, { error: 'invalid_client' })
    if (f.get('grant_type') === 'authorization_code') {
      const entry = codes.get(f.get('code'))
      codes.delete(f.get('code'))
      const verifier = f.get('code_verifier') || ''
      const challenge = b64url(crypto.createHash('sha256').update(verifier).digest())
      if (!entry || entry.redirectUri !== f.get('redirect_uri') || entry.challenge !== challenge) {
        return send(req, res, 400, { error: 'invalid_grant' })
      }
      counts.code++
      return send(req, res, 200, issue(entry.user))
    }
    if (f.get('grant_type') === 'refresh_token') {
      const user = refreshTokens.get(f.get('refresh_token'))
      refreshTokens.delete(f.get('refresh_token'))
      if (!user) {
        counts.refreshRejected++
        return send(req, res, 400, { error: 'invalid_grant' })
      }
      counts.refresh++
      return send(req, res, 200, issue(user))
    }
    return send(req, res, 400, { error: 'unsupported_grant_type' })
  }

  if (path === '/revoke' && req.method === 'POST') {
    const f = await form(req)
    refreshTokens.delete(f.get('token'))
    counts.revoke++
    // as authentik's revoke endpoint: it acts on the call but sends no CORS headers back
    return send(req, res, 200, '', {}, false)
  }

  if (path === '/jwks') return send(req, res, 200, { keys: [JWK] })

  if (path === '/userinfo') {
    const token = (req.headers.authorization || '').replace(/^Bearer /, '')
    const [, body] = token.split('.')
    const sub = body ? JSON.parse(Buffer.from(body, 'base64url').toString()).sub : null
    const user = Object.values(USERS).find((u) => u.sub === sub)
    return user ? send(req, res, 200, { sub, email: user.email, name: user.name }) : send(req, res, 401, {})
  }

  // test controls: end every sign-in (as when authentik's session ends), pick the next user
  if (path === '/control/revoke-all' && req.method === 'POST') {
    refreshTokens.clear()
    return send(req, res, 200, { ok: true })
  }
  if (path === '/control/user' && req.method === 'POST') {
    const name = (await form(req)).get('name')
    if (!(name in USERS)) return send(req, res, 400, { error: 'unknown user' })
    current = name
    return send(req, res, 200, { current })
  }
  if (path === '/control/counts') return send(req, res, 200, counts)
  if (path === '/health') return send(req, res, 200, 'ok')
  return send(req, res, 404, 'not found')
})

server.listen(PORT, () => console.log(`fake OIDC on ${PORT}, issuer ${ISSUER}, redirects ${REDIRECTS.join(' ')}`))
