// The sign-in and the API client against stubbed browser globals: the provider's behaviour they
// rely on (a refresh token is spent on use and replaced; 400 invalid_grant once it is spent or
// revoked) is the fake server's in stack/fake-oidc, and the real one's.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ApiError, api, setSignedOutHandler } from '../src/api/client'
import { SignInFailed, SignInUnavailable, SignedOut, accessToken, completeSignIn, signIn, signOut } from '../src/auth/session'
import { loadConfig } from '../src/config'

class MemoryStorage {
  private m = new Map<string, string>()
  getItem(k: string) { return this.m.get(k) ?? null }
  setItem(k: string, v: string) { this.m.set(k, String(v)) }
  removeItem(k: string) { this.m.delete(k) }
  clear() { this.m.clear() }
}

/** navigator.locks with one holder at a time, as the browser's. */
function locks() {
  let tail: Promise<unknown> = Promise.resolve()
  return {
    request<T>(_name: string, fn: () => Promise<T>): Promise<T> {
      const run = tail.then(fn, fn)
      tail = run.catch(() => undefined)
      return run
    },
  }
}

type Handler = (url: string, init: RequestInit | undefined) => Response | Promise<Response>
let handler: Handler
const calls: { url: string; body: URLSearchParams | null; auth: string | null }[] = []

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const tokens = (n: number, ttl = 300) => json(200, { access_token: `a${n}`, refresh_token: `r${n}`, expires_in: ttl })
const stored = () => JSON.parse(localStorage.getItem('canstream.auth') ?? 'null')
const signedInWith = (accessTokenValue: string, refreshToken: string | null, inMs: number) =>
  localStorage.setItem('canstream.auth', JSON.stringify({ accessToken: accessTokenValue, refreshToken, expiresAt: Date.now() + inMs }))

beforeEach(async () => {
  vi.stubGlobal('localStorage', new MemoryStorage())
  vi.stubGlobal('sessionStorage', new MemoryStorage())
  vi.stubGlobal('window', { location: { origin: 'https://site.test' }, addEventListener() {}, removeEventListener() {} })
  vi.stubGlobal('navigator', { locks: locks() })
  calls.length = 0
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers)
    calls.push({ url, body: init?.body instanceof URLSearchParams ? init.body : null, auth: headers.get('Authorization') })
    if (url === '/config.json') {
      return json(200, { authorizeUrl: 'https://auth.test/authorize', tokenUrl: 'https://auth.test/token',
        revokeUrl: 'https://auth.test/revoke', clientId: 'phone-gateway' })
    }
    return handler(url, init)
  })
  await loadConfig()
  calls.length = 0
  setSignedOutHandler(() => {})
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('starting a sign-in', () => {
  it('sends the user once, with the state it stored, however many calls find the sign-in ended', async () => {
    const assign = vi.fn()
    vi.stubGlobal('window', { location: { origin: 'https://site.test', assign }, addEventListener() {}, removeEventListener() {} })
    await Promise.all([signIn('/drives/a'), signIn('/drives/a'), signIn('/')])
    expect(assign).toHaveBeenCalledTimes(1)
    const sent = new URL(assign.mock.calls[0][0] as string).searchParams
    const pending = JSON.parse(sessionStorage.getItem('canstream.signin')!)
    expect(sent.get('state')).toBe(pending.state)
    expect(pending.returnTo).toBe('/drives/a')
    expect(sent.get('code_challenge_method')).toBe('S256')
    expect(sent.get('redirect_uri')).toBe('https://site.test/callback')
  })
})

describe('finishing a sign-in', () => {
  const pending = (returnTo: string) =>
    sessionStorage.setItem('canstream.signin', JSON.stringify({ state: 'st', verifier: 'ver', returnTo }))

  it('exchanges the code with its verifier and goes back where the user was', async () => {
    pending('/drives/abc')
    handler = () => tokens(1)
    expect(await completeSignIn('?code=c1&state=st')).toBe('/drives/abc')
    expect(Object.fromEntries(calls[0].body!)).toMatchObject({
      grant_type: 'authorization_code', code: 'c1', code_verifier: 'ver', redirect_uri: 'https://site.test/callback',
      client_id: 'phone-gateway',
    })
    expect(stored()).toMatchObject({ accessToken: 'a1', refreshToken: 'r1' })
    expect(sessionStorage.getItem('canstream.signin')).toBeNull()
    expect(sessionStorage.getItem('canstream.signedInAt')).not.toBeNull()
  })

  it('refuses a return address on another site', async () => {
    pending('//elsewhere.test/x')
    handler = () => tokens(1)
    expect(await completeSignIn('?code=c1&state=st')).toBe('/')
  })

  it('refuses a callback whose state is not the one it sent, without calling the server', async () => {
    pending('/')
    handler = () => tokens(1)
    await expect(completeSignIn('?code=c1&state=other')).rejects.toBeInstanceOf(SignInFailed)
    expect(calls).toHaveLength(0)
  })

  it('refuses a second use of the same callback (the pending sign-in is spent)', async () => {
    pending('/')
    handler = () => tokens(1)
    await completeSignIn('?code=c1&state=st')
    await expect(completeSignIn('?code=c1&state=st')).rejects.toBeInstanceOf(SignInFailed)
  })

  it('shows the server\'s own reason when it sends an error back', async () => {
    pending('/')
    await expect(completeSignIn('?error=access_denied&error_description=Not+allowed')).rejects.toThrow('Not allowed')
  })

  it('says the server refused when the code is no good', async () => {
    pending('/')
    handler = () => json(400, { error: 'invalid_grant' })
    await expect(completeSignIn('?code=c1&state=st')).rejects.toBeInstanceOf(SignInFailed)
    expect(stored()).toBeNull()
  })
})

describe('keeping the sign-in alive', () => {
  it('uses the access token while it has more than 30 s left, without a call', async () => {
    signedInWith('a0', 'r0', 120_000)
    expect(await accessToken()).toBe('a0')
    expect(calls).toHaveLength(0)
  })

  it('refreshes just before it runs out and keeps the replacement refresh token', async () => {
    signedInWith('a0', 'r0', 10_000)
    handler = () => tokens(1)
    expect(await accessToken()).toBe('a1')
    expect(Object.fromEntries(calls[0].body!)).toMatchObject({ grant_type: 'refresh_token', refresh_token: 'r0' })
    expect(stored()).toMatchObject({ accessToken: 'a1', refreshToken: 'r1' })
  })

  it('keeps the old refresh token when the server sends no new one', async () => {
    signedInWith('a0', 'r0', 0)
    handler = () => json(200, { access_token: 'a1', expires_in: 300 })
    await accessToken()
    expect(stored().refreshToken).toBe('r0')
  })

  it.each([['with', true], ['without', false]])('spends the refresh token once when two calls need a refresh at the same time (%s Web Locks)', async (_, withLocks) => {
    if (!withLocks) vi.stubGlobal('navigator', {})
    signedInWith('a0', 'r0', 0)
    let n = 0
    handler = (_u, init) => {
      const rt = new URLSearchParams(init!.body as URLSearchParams).get('refresh_token')
      // the provider replaces the refresh token on use: spending r0 twice would be refused
      return rt === 'r0' && n++ === 0 ? tokens(1) : json(400, { error: 'invalid_grant' })
    }
    const [x, y] = await Promise.all([accessToken(), accessToken()])
    expect([x, y]).toEqual(['a1', 'a1'])
    expect(calls).toHaveLength(1)
    expect(stored().refreshToken).toBe('r1')
  })

  it('shares one refresh even when the server issues the same access token again', async () => {
    signedInWith('a0', 'r0', 0)
    let n = 0
    handler = (_u, init) => {
      const rt = new URLSearchParams(init!.body as URLSearchParams).get('refresh_token')
      // same claims within one second: the same signed token, a new refresh token
      return rt === 'r0' && n++ === 0
        ? json(200, { access_token: 'a0', refresh_token: 'r1', expires_in: 300 })
        : json(400, { error: 'invalid_grant' })
    }
    expect(await Promise.all([accessToken(), accessToken(), accessToken()])).toEqual(['a0', 'a0', 'a0'])
    expect(calls).toHaveLength(1)
  })

  it('refreshes a token the API refused even though the browser thinks it is current', async () => {
    signedInWith('a0', 'r0', 120_000)
    handler = () => tokens(1)
    expect(await accessToken(true)).toBe('a1')
    expect(calls).toHaveLength(1)
  })

  it('signs out when the refresh token is refused (revoked or expired)', async () => {
    signedInWith('a0', 'r0', 0)
    handler = () => json(400, { error: 'invalid_grant' })
    await expect(accessToken()).rejects.toBeInstanceOf(SignedOut)
    expect(stored()).toBeNull()
  })

  it('stays signed in when the sign-in server cannot be reached', async () => {
    signedInWith('a0', 'r0', 0)
    handler = () => { throw new TypeError('network') }
    await expect(accessToken()).rejects.toBeInstanceOf(SignInUnavailable)
    expect(stored()).toMatchObject({ refreshToken: 'r0' })
  })

  it('stays signed in when the sign-in server has a fault', async () => {
    signedInWith('a0', 'r0', 0)
    handler = () => new Response('oops', { status: 502 })
    await expect(accessToken()).rejects.toThrow('answered 502')
    expect(stored()).not.toBeNull()
  })

  it('signs out without a call when there is no refresh token to use', async () => {
    signedInWith('a0', null, 0)
    await expect(accessToken()).rejects.toBeInstanceOf(SignedOut)
    expect(calls).toHaveLength(0)
  })

  it('signing out forgets the tokens and revokes the refresh token, even if the revoke fails', async () => {
    signedInWith('a0', 'r0', 120_000)
    handler = () => { throw new TypeError('network') }
    await signOut()
    expect(stored()).toBeNull()
    expect(calls[0].url).toBe('https://auth.test/revoke')
    expect(Object.fromEntries(calls[0].body!)).toMatchObject({ token: 'r0', token_type_hint: 'refresh_token' })
  })
})

describe('calling the API', () => {
  it('sends the access token', async () => {
    signedInWith('a0', 'r0', 120_000)
    handler = () => json(200, { ok: 1 })
    expect(await api('/me')).toEqual({ ok: 1 })
    expect(calls[0]).toMatchObject({ url: '/api/app/me', auth: 'Bearer a0' })
  })

  it('refreshes once and retries when the API refuses a token our clock thinks is current', async () => {
    signedInWith('a0', 'r0', 120_000)
    handler = (url, init) => {
      if (url.startsWith('https://auth.test')) return tokens(1)
      return new Headers(init?.headers).get('Authorization') === 'Bearer a1' ? json(200, { ok: 1 }) : json(401, {})
    }
    expect(await api('/me')).toEqual({ ok: 1 })
    expect(calls.map((c) => c.url)).toEqual(['/api/app/me', 'https://auth.test/token', '/api/app/me'])
  })

  it('reports a sign-out when the API refuses a fresh token too', async () => {
    signedInWith('a0', 'r0', 120_000)
    handler = (url) => (url.startsWith('https://auth.test') ? tokens(1) : json(401, {}))
    const ended = vi.fn()
    setSignedOutHandler(ended)
    await expect(api('/me')).rejects.toBeInstanceOf(SignedOut)
    expect(ended).toHaveBeenCalledOnce()
  })

  it('reports a sign-out with no call when there are no tokens', async () => {
    const ended = vi.fn()
    setSignedOutHandler(ended)
    await expect(api('/me')).rejects.toBeInstanceOf(SignedOut)
    expect(ended).toHaveBeenCalledOnce()
    expect(calls).toHaveLength(0)
  })

  it('says the server cannot be reached when the network fails', async () => {
    signedInWith('a0', 'r0', 120_000)
    handler = () => { throw new TypeError('network') }
    await expect(api('/me')).rejects.toMatchObject({ status: 0, message: expect.stringContaining("Can't reach") })
  })

  it('shows the API\'s own reason, or the status when the answer is not JSON', async () => {
    signedInWith('a0', 'r0', 120_000)
    handler = () => json(409, { detail: 'still recording' })
    await expect(api('/sessions/x', { method: 'DELETE' })).rejects.toEqual(new ApiError(409, 'still recording'))
    handler = () => new Response('<html>bad gateway</html>', { status: 502 })
    await expect(api('/me')).rejects.toMatchObject({ status: 502, message: expect.stringContaining('502') })
  })

  it('returns nothing for a 204', async () => {
    signedInWith('a0', 'r0', 120_000)
    handler = () => new Response(null, { status: 204 })
    expect(await api('/sessions/x', { method: 'DELETE' })).toBeUndefined()
  })
})
