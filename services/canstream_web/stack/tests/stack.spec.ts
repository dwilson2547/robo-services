// The site against the real registry and drive-summary (stack/stack.sh up, freshly seeded), with
// the fake sign-in server: it signs in without a login screen, refreshes with rotation, and
// takes test controls (/control/*). Access lasts 40 s there (docker-compose.yml), so a sign-in
// really does run out within a test. The tests change the stack and run in order.
import { type APIRequestContext, type Page, expect, test } from '@playwright/test'

import { blankTiles } from '../../e2e/support'

const OIDC = 'http://localhost:9400'

test.describe.configure({ mode: 'serial' })

interface Counts { authorize: number; code: number; refresh: number; refreshRejected: number; revoke: number }
const counts = async (request: APIRequestContext): Promise<Counts> => (await request.get(`${OIDC}/control/counts`)).json()
const asUser = (request: APIRequestContext, name: 'driver' | 'other') => request.post(`${OIDC}/control/user`, { form: { name } })

/** Move this browser's idea of when its access token runs out, without touching the server's. */
const tokenEndsIn = (page: Page, ms: number) => page.evaluate((inMs) => {
  const t = JSON.parse(localStorage.getItem('canstream.auth')!)
  localStorage.setItem('canstream.auth', JSON.stringify({ ...t, expiresAt: Date.now() + inMs }))
}, ms)

const rows = (page: Page) => page.locator('table.drives tbody tr')

test.beforeEach(async ({ page, request }) => {
  await blankTiles(page)
  await asUser(request, 'driver')
})

test('signs in through the provider and lists only the user\'s own drives', async ({ page, request }) => {
  const before = await counts(request)
  await page.goto('/')
  await expect(rows(page)).toHaveCount(3)
  await expect(page.getByRole('button', { name: 'Test Driver' })).toBeVisible()
  expect((await counts(request)).code).toBe(before.code + 1)
  await page.goto('/drives/stack-other')
  await expect(page.getByText('Drive not found')).toBeVisible()
})

test('the drive page shows what drive-summary made of the seeded drive', async ({ page }) => {
  await page.goto('/drives/stack-a')
  await expect(page.getByTestId('summary-card')).toContainText('mi')
  const moments = page.locator('table.moments tbody tr')
  // the seed (stack/seed/seed.py): a pothole at 40 s, a hard stop, a right then a left corner
  await expect(moments.filter({ hasText: 'Road hit' })).toContainText('40s')
  await expect(moments.filter({ hasText: 'Hard braking' })).toHaveCount(1)
  await expect(moments.filter({ hasText: 'Corner right' })).toHaveCount(1)
  await expect(moments.filter({ hasText: 'Corner left' })).toHaveCount(1)
  await expect(page.getByTestId('road-card')).toContainText('Very rough')
})

test('a sign-in about to run out is refreshed without the user noticing', async ({ page, request }) => {
  await page.goto('/')
  await expect(rows(page)).toHaveCount(3)
  const before = await counts(request)
  await tokenEndsIn(page, 5_000)
  await rows(page).nth(1).click()
  await expect(page.getByTestId('summary-card')).toBeVisible()
  const after = await counts(request)
  // the drive page's three calls share one refresh: the provider would refuse a second use
  expect(after.refresh).toBe(before.refresh + 1)
  expect(after.refreshRejected).toBe(before.refreshRejected)
})

test('an access token the registry refuses as expired is refreshed and the call retried', async ({ page, request }) => {
  await page.goto('/')
  await expect(rows(page)).toHaveCount(3)
  // the browser believes its token is good for an hour; the server's 40 s run out
  await tokenEndsIn(page, 3_600_000)
  await page.waitForTimeout(42_000)
  const before = await counts(request)
  const refused: number[] = []
  page.on('response', (r) => r.url().includes('/api/app/') && r.status() === 401 && refused.push(r.status()))
  await rows(page).nth(1).click()
  await expect(page.getByTestId('summary-card')).toBeVisible()
  expect(refused.length).toBeGreaterThan(0)
  expect((await counts(request)).refresh).toBeGreaterThan(before.refresh)
})

test('an ended sign-in goes back through sign-in to the page the user was on', async ({ page, request }) => {
  await page.goto('/drives/stack-a')
  await expect(page.getByTestId('summary-card')).toBeVisible()
  // signed in long ago, as far as the loop guard knows; then the provider ends every sign-in
  await page.evaluate(() => sessionStorage.removeItem('canstream.signedInAt'))
  await request.post(`${OIDC}/control/revoke-all`)
  await tokenEndsIn(page, 0)
  const before = await counts(request)
  await page.getByRole('link', { name: 'Drives' }).first().click()
  await expect(rows(page)).toHaveCount(3)
  const after = await counts(request)
  expect(after.refreshRejected).toBe(before.refreshRejected + 1)
  expect(after.authorize).toBe(before.authorize + 1)
  await expect(page).toHaveURL('/')
})

test('a sign-in that ends within a minute of starting stops at a prompt', async ({ page, request }) => {
  await page.goto('/')
  await expect(rows(page)).toHaveCount(3)
  await request.post(`${OIDC}/control/revoke-all`)
  await tokenEndsIn(page, 0)
  await rows(page).nth(1).click()
  await expect(page.getByText("Your sign-in didn't hold")).toBeVisible()
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page).toHaveURL(/\/drives\/stack-a$/)
  await expect(page.getByTestId('summary-card')).toBeVisible()
})

test('signing out revokes the sign-in at the provider', async ({ page, request }) => {
  await page.goto('/')
  await expect(rows(page)).toHaveCount(3)
  const before = await counts(request)
  const errors: string[] = []
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()))
  await page.getByRole('button', { name: 'Test Driver' }).click()
  await page.getByRole('button', { name: 'Sign out' }).click()
  await expect(page.getByText("You're signed out")).toBeVisible()
  await expect.poll(async () => (await counts(request)).revoke).toBe(before.revoke + 1)
  // the provider's revoke sends no CORS headers: the call must not log a CORS error
  expect(errors).toEqual([])
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(rows(page)).toHaveCount(3)
})

test('another user sees only their own drive', async ({ page, request }) => {
  await asUser(request, 'other')
  await page.goto('/')
  await expect(page.getByRole('button', { name: 'Other Driver' })).toBeVisible()
  await expect(rows(page)).toHaveCount(1)
  await page.goto('/drives/stack-a')
  await expect(page.getByText('Drive not found')).toBeVisible()
})

test('deleting a drive removes it from the registry', async ({ page }) => {
  await page.goto('/drives/stack-empty')
  await page.getByRole('button', { name: 'Delete drive' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete drive' }).click()
  await expect(page.getByText('Deleted the drive of')).toBeVisible()
  await expect(rows(page)).toHaveCount(2)
  await page.goto('/drives/stack-empty')
  await expect(page.getByText('Drive not found')).toBeVisible()
})
