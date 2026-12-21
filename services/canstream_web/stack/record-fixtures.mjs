// Records the API's answers from a freshly seeded stack (./stack.sh up) into e2e/fixtures/, so
// the mocked browser tests (e2e/) run on what the real registry and drive-summary send rather
// than on hand-written JSON. Re-run after an API or summary change: node stack/record-fixtures.mjs
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

const FRONT = 'http://localhost:8088'
const OIDC = 'http://localhost:9400'
const OUT = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'e2e', 'fixtures')

// sign in as the stack's driver, as the site does: code flow with PKCE
const verifier = crypto.randomBytes(32).toString('base64url')
const challenge = crypto.createHash('sha256').update(verifier).digest('base64url')
const redirect = `${FRONT}/callback`
const authorize = await fetch(`${OIDC}/authorize?${new URLSearchParams({
  client_id: 'phone-gateway', response_type: 'code', redirect_uri: redirect, scope: 'openid', state: 'rec',
  code_challenge: challenge, code_challenge_method: 'S256',
})}`, { redirect: 'manual' })
const code = new URL(authorize.headers.get('location')).searchParams.get('code')
const signedIn = await fetch(`${OIDC}/token`, {
  method: 'POST',
  body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirect, code_verifier: verifier, client_id: 'phone-gateway' }),
})
if (!signedIn.ok) throw new Error(`sign-in: ${signedIn.status}`)
const { access_token: bearer } = await signedIn.json()

async function get(p) {
  const r = await fetch(`${FRONT}/api/app${p}`, { headers: { Authorization: `Bearer ${bearer}` } })
  if (!r.ok) throw new Error(`${p}: ${r.status}`)
  return r.json()
}

/** The first message of a drive's live stream: the drive so far. */
async function liveStart(id) {
  const stop = new AbortController()
  const r = await fetch(`${FRONT}/api/app/sessions/${id}/live`, { headers: { Authorization: `Bearer ${bearer}` }, signal: stop.signal })
  if (!r.ok) throw new Error(`live ${id}: ${r.status}`)
  let text = ''
  for await (const chunk of r.body.pipeThrough(new TextDecoderStream())) {
    text += chunk
    if (text.includes('\n\n')) break
  }
  stop.abort()
  const [event, data] = text.split('\n\n')[0].split('\n')
  if (event !== 'event: start') throw new Error(`live ${id} began with ${event}`)
  return JSON.parse(data.slice('data: '.length))
}

const fixtures = {
  me: await get('/me'),
  vehicles: await get('/vehicles'),
  // the Drives page's default: yours and the ones shared with you
  sessions: await get('/sessions?limit=30&offset=0&whose=all'),
  'session-stack-a': await get('/sessions/stack-a'),
  'session-stack-rec': await get('/sessions/stack-rec'),
  'session-stack-empty': await get('/sessions/stack-empty'),
  'summary-stack-a': await get('/sessions/stack-a/summary'),
  'track-stack-a': await get('/sessions/stack-a/track'),
  'track-stack-rec': await get('/sessions/stack-rec/track'),
  // plan step 2: Cars, Tracks, Settings
  dbcs: await get('/dbcs'),
  'road-scales-1': await get('/vehicles/1/road-scales'),
  'road-scales-2': await get('/vehicles/2/road-scales'),
  tracks: await get('/tracks'),
  devices: await get('/devices'),
  // plan step 3: sharing. stack-shared is the other user's, seen through their privacy zone
  shares: await get('/shares'),
  zones: await get('/zones'),
  'people-other': await get('/people?q=other'),
  'session-stack-shared': await get('/sessions/stack-shared'),
  'summary-stack-shared': await get('/sessions/stack-shared/summary'),
  'track-stack-shared': await get('/sessions/stack-shared/track'),
  // plan step 4: a drive being recorded, as its live stream begins
  'live-stack-rec': await liveStart('stack-rec'),
}
if (fixtures.sessions.length !== 4) throw new Error(`expected the 4 seeded drives, got ${fixtures.sessions.length}: re-seed first`)
if (fixtures.shares.by_me.length !== 1 || fixtures.shares.with_me.length !== 1) throw new Error('expected the seeded shares: re-seed first')
if (!fixtures.devices.some((d) => d.upload_key_at)) throw new Error('the seeded phone has no upload key: re-seed first')
fs.mkdirSync(OUT, { recursive: true })
for (const [name, body] of Object.entries(fixtures)) {
  fs.writeFileSync(path.join(OUT, `${name}.json`), JSON.stringify(body, null, 1) + '\n')
}
console.log(`recorded ${Object.keys(fixtures).length} fixtures to ${OUT}`)
