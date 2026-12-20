import { expect, test } from '@playwright/test'

import { blankTiles, recordedApi } from './support'

// public/config.json (the vite preview's) points sign-in at localhost:9400; these tests answer
// for it, as authentik would.
const AUTH = 'http://localhost:9400'

test.beforeEach(async ({ page }) => {
  await blankTiles(page)
  await recordedApi(page)
})

test('signed out, a deep link goes through sign-in and comes back to the same drive', async ({ page }) => {
  let exchanged: URLSearchParams | null = null
  await page.route(`${AUTH}/authorize?*`, (route) => {
    const q = new URL(route.request().url()).searchParams
    expect(q.get('code_challenge_method')).toBe('S256')
    expect(q.get('scope')).toContain('offline_access')
    const back = new URL(q.get('redirect_uri')!)
    back.searchParams.set('code', 'the-code')
    back.searchParams.set('state', q.get('state')!)
    return route.fulfill({ status: 302, headers: { Location: back.toString() } })
  })
  await page.route(`${AUTH}/token`, (route) => {
    exchanged = new URLSearchParams(route.request().postData() ?? '')
    return route.fulfill({
      contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': 'http://localhost:4173' },
      body: JSON.stringify({ access_token: 'a1', refresh_token: 'r1', expires_in: 300 }),
    })
  })
  await page.goto('/drives/stack-a')
  await expect(page).toHaveURL(/\/drives\/stack-a$/)
  await expect(page.getByTestId('summary-card')).toBeVisible()
  expect(exchanged!.get('grant_type')).toBe('authorization_code')
  expect(exchanged!.get('code')).toBe('the-code')
  expect(exchanged!.get('code_verifier')).toBeTruthy()
})

test('a callback that does not match the sign-in it started is refused', async ({ page }) => {
  await page.goto('/callback?code=stolen&state=not-ours')
  await expect(page.getByText("Sign-in didn't finish")).toBeVisible()
  await expect(page.getByText('expired or was opened in another tab')).toBeVisible()
})

test('a sign-in that ends straight after it started stops at a prompt instead of looping', async ({ page }) => {
  // signed in a moment ago, and the API refuses the sign-in and its refresh
  await page.addInitScript(() => {
    sessionStorage.setItem('canstream.signedInAt', String(Date.now()))
    localStorage.setItem('canstream.auth', JSON.stringify({ accessToken: 'x', refreshToken: 'r', expiresAt: Date.now() + 3_600_000 }))
  })
  await page.route('**/api/app/me', (route) => route.fulfill({ status: 401, body: '{}' }))
  await page.route(`${AUTH}/token`, (route) => route.fulfill({
    contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': 'http://localhost:4173' },
    body: JSON.stringify({ access_token: 'y', refresh_token: 'r2', expires_in: 300 }),
  }))
  await page.goto('/')
  await expect(page.getByText("Your sign-in didn't hold")).toBeVisible()
  await expect(page).toHaveURL('http://localhost:4173/')
})

test('signing out forgets the sign-in, revokes it, and stops at a prompt', async ({ page }) => {
  await page.addInitScript(() => {
    if (sessionStorage.getItem('test.seeded')) return
    sessionStorage.setItem('test.seeded', '1')
    localStorage.setItem('canstream.auth', JSON.stringify({ accessToken: 'a', refreshToken: 'r-out', expiresAt: Date.now() + 3_600_000 }))
  })
  let revoked = ''
  // as authentik's revoke: it acts on the call but sends no CORS headers back
  await page.route(`${AUTH}/revoke`, (route) => {
    revoked = new URLSearchParams(route.request().postData() ?? '').get('token') ?? ''
    return route.fulfill({ status: 200, body: '' })
  })
  await page.goto('/')
  await page.getByRole('button', { name: 'Test Driver' }).click()
  await page.getByRole('button', { name: 'Sign out' }).click()
  await expect(page.getByText("You're signed out")).toBeVisible()
  expect(revoked).toBe('r-out')
  expect(await page.evaluate(() => localStorage.getItem('canstream.auth'))).toBeNull()
  // that it logs no CORS error is checked on the real stack: a fulfilled route skips that check
})
