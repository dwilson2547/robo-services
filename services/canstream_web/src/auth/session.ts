// Sign-in with authentik's phone-gateway provider, the one the phone app uses: the
// authorization-code flow with PKCE (a public client, no secret), and silent refresh with the
// refresh token (offline_access). Using the same provider is what makes this site see the same
// user id (sub) the phone's drives are recorded under.

import { config } from '../config'
import { challengeOf, randomString } from './pkce'

const STORE_KEY = 'canstream.auth'
const PENDING_KEY = 'canstream.signin'
const LAST_SIGN_IN_KEY = 'canstream.signedInAt'
const SCOPE = 'openid profile email offline_access'
/** Refresh this long before the access token runs out, so a call never goes out with a dying one. */
const EARLY_MS = 30_000

interface Tokens {
  accessToken: string
  refreshToken: string | null
  /** ms since the epoch */
  expiresAt: number
}

/** The sign-in has ended (refresh refused or no tokens): the user has to sign in again. */
export class SignedOut extends Error {
  constructor() {
    super('signed out')
  }
}

/** The sign-in server couldn't be reached or answered oddly: try again, don't sign out. */
export class SignInUnavailable extends Error {}

/** The redirect back from the sign-in server can't be completed (stale, tampered, refused). */
export class SignInFailed extends Error {}

function read(): Tokens | null {
  try {
    const t = JSON.parse(localStorage.getItem(STORE_KEY) ?? 'null') as Tokens | null
    return t && typeof t.accessToken === 'string' && typeof t.expiresAt === 'number' ? t : null
  } catch {
    return null
  }
}

function write(t: Tokens | null): void {
  if (t) localStorage.setItem(STORE_KEY, JSON.stringify(t))
  else localStorage.removeItem(STORE_KEY)
}

export function isSignedIn(): boolean {
  return read() !== null
}

/** Called with true when another tab signs out (or in), so this one can follow. */
export function onSignInChange(listener: (signedIn: boolean) => void): () => void {
  const handler = (e: StorageEvent) => {
    if (e.key === STORE_KEY) listener(e.newValue !== null)
  }
  window.addEventListener('storage', handler)
  return () => window.removeEventListener('storage', handler)
}

function redirectUri(): string {
  return `${window.location.origin}/callback`
}

/** Seconds since this browser last completed a sign-in, or null; guards against sign-in loops. */
export function secondsSinceSignIn(): number | null {
  const at = Number(sessionStorage.getItem(LAST_SIGN_IN_KEY))
  return at > 0 ? (Date.now() - at) / 1000 : null
}

// The redirect underway, if any. A page's parallel reads can all find the sign-in ended at once;
// they share one redirect, so the state stored is the one the provider sends back.
let redirecting: Promise<void> | null = null

/** Go to the sign-in server; it comes back to /callback, which returns to `returnTo`. */
export function signIn(returnTo: string): Promise<void> {
  if (!redirecting) {
    const started = startSignIn(returnTo)
    redirecting = started
    started.catch(() => { redirecting = null })
    // back from the sign-in page through the back-forward cache: this page may sign in again
    window.addEventListener('pageshow', (e) => { if (e.persisted) redirecting = null }, { once: true })
  }
  return redirecting
}

async function startSignIn(returnTo: string): Promise<void> {
  const c = config()
  const verifier = randomString(48)
  const state = randomString(16)
  sessionStorage.setItem(PENDING_KEY, JSON.stringify({ state, verifier, returnTo }))
  const url = new URL(c.authorizeUrl)
  url.search = new URLSearchParams({
    client_id: c.clientId,
    response_type: 'code',
    redirect_uri: redirectUri(),
    scope: SCOPE,
    state,
    code_challenge: await challengeOf(verifier),
    code_challenge_method: 'S256',
  }).toString()
  window.location.assign(url.toString())
}

/** Only same-site paths: a return address must never send the user elsewhere. */
function safeReturn(path: unknown): string {
  return typeof path === 'string' && path.startsWith('/') && !path.startsWith('//') ? path : '/'
}

/** Finish the sign-in from /callback's query; returns where to go next. */
export async function completeSignIn(search: string): Promise<string> {
  const params = new URLSearchParams(search)
  let pending: { state?: string; verifier?: string; returnTo?: string } | null = null
  try {
    pending = JSON.parse(sessionStorage.getItem(PENDING_KEY) ?? 'null')
  } catch {
    pending = null
  }
  sessionStorage.removeItem(PENDING_KEY)
  const error = params.get('error')
  if (error) throw new SignInFailed(params.get('error_description') || error)
  const code = params.get('code')
  if (!pending?.verifier || !code || params.get('state') !== pending.state) {
    throw new SignInFailed('This sign-in link has expired or was opened in another tab.')
  }
  try {
    write(await tokenRequest({
      grant_type: 'authorization_code', code, redirect_uri: redirectUri(),
      code_verifier: pending.verifier, client_id: config().clientId,
    }))
  } catch (e) {
    if (e instanceof SignedOut) throw new SignInFailed('The sign-in server refused the sign-in. Try again.')
    throw e
  }
  sessionStorage.setItem(LAST_SIGN_IN_KEY, String(Date.now()))
  return safeReturn(pending.returnTo)
}

async function tokenRequest(body: Record<string, string>): Promise<Tokens> {
  let res: Response
  try {
    res = await fetch(config().tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(body),
    })
  } catch {
    throw new SignInUnavailable("Can't reach the sign-in server. Check the connection and try again.")
  }
  if (res.status === 400 || res.status === 401) throw new SignedOut()
  if (!res.ok) throw new SignInUnavailable(`The sign-in server answered ${res.status}. Try again shortly.`)
  const j = (await res.json()) as { access_token?: string; refresh_token?: string; expires_in?: number }
  if (!j.access_token) throw new SignInUnavailable('The sign-in server sent no access token.')
  return {
    accessToken: j.access_token,
    refreshToken: j.refresh_token ?? null,
    expiresAt: Date.now() + (j.expires_in ?? 300) * 1000,
  }
}

/**
 * A current access token, refreshed when it is about to run out (or `force`, after the API
 * refused it). Throws SignedOut when the sign-in has ended, SignInUnavailable when the sign-in
 * server can't be reached.
 */
export async function accessToken(force = false): Promise<string> {
  const t = read()
  if (!t) throw new SignedOut()
  if (!force && t.expiresAt - Date.now() > EARLY_MS) return t.accessToken
  return refresh(force ? t.accessToken : null)
}

/** The refresh underway in this tab, where there are no Web Locks to share it through. */
let refreshing: Promise<string> | null = null

/** `refused`: the access token the API turned down, which a refresh must replace. */
async function refresh(refused: string | null): Promise<string> {
  // One refresh at a time, across tabs too: the provider replaces the refresh token on every use,
  // so two tabs spending the same one at once would sign each other out.
  const run = async (): Promise<string> => {
    const now = read()
    if (!now) throw new SignedOut()
    // Fresh again after the wait: another tab, or another call here, refreshed meanwhile. Judged by
    // the expiry, not by the token changing: a provider can issue the same token twice in a second.
    if (now.expiresAt - Date.now() > EARLY_MS && now.accessToken !== refused) return now.accessToken
    if (!now.refreshToken) {
      write(null)
      throw new SignedOut()
    }
    try {
      const next = await tokenRequest({
        grant_type: 'refresh_token', refresh_token: now.refreshToken, client_id: config().clientId,
      })
      write({ ...next, refreshToken: next.refreshToken ?? now.refreshToken })
      return next.accessToken
    } catch (e) {
      if (e instanceof SignedOut) write(null)
      throw e
    }
  }
  if (navigator.locks) return navigator.locks.request('canstream-refresh', run)
  // no Web Locks (an old browser): calls in this tab at least share one refresh
  refreshing ??= run().finally(() => {
    refreshing = null
  })
  return refreshing
}

/** Forget the sign-in here and revoke its refresh token at the provider. */
export async function signOut(): Promise<void> {
  const t = read()
  write(null)
  if (!t?.refreshToken) return
  try {
    // authentik's revoke endpoint sends no CORS headers (its token endpoint does), so the reply
    // can't be read here; a form POST goes out without a preflight all the same, and no-cors
    // says so instead of logging a CORS error on every sign-out
    await fetch(config().revokeUrl, {
      method: 'POST',
      mode: 'no-cors',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: t.refreshToken, token_type_hint: 'refresh_token', client_id: config().clientId }),
    })
  } catch {
    // Best effort: this browser has already forgotten the token, and an unrevoked one still
    // runs out on its own (the provider's refresh lifetime).
  }
}
