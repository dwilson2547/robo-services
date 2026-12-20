import { type Page, expect, test } from '@playwright/test'

import { type ApiState, standard } from './support'

let api: ApiState

test.beforeEach(async ({ page }) => {
  api = await standard(page)
})

const phones = (page: Page) => page.locator('table.devices tbody tr')

test('units apply to every page at once and stay in this browser', async ({ page }) => {
  await page.goto('/settings')
  await expect(page.getByRole('button', { name: /^Imperial/ })).toHaveAttribute('aria-pressed', 'true')
  await page.getByRole('button', { name: /^Metric/ }).click()
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Drives' }).click()
  // the recorded drive is 2.39 mi
  await expect(page.locator('table.drives tbody tr').nth(1)).toContainText('3.85 km')
  await page.reload()
  await expect(page.locator('table.drives tbody tr').nth(1)).toContainText('3.85 km')
})

test('shows the account and signs out from it', async ({ page }) => {
  await page.goto('/settings')
  await expect(page.locator('dl.lines')).toHaveText(/NameTest Driver\s*Emaildriver@example\.com/)
  await page.route('http://localhost:9400/**', (r) => r.fulfill({ status: 200, body: '' }))
  await page.locator('section').filter({ hasText: 'Account' }).getByRole('button', { name: 'Sign out' }).click()
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible()
})

test('lists the phones, most recently seen first, with their upload keys', async ({ page }) => {
  await page.goto('/settings')
  await expect(phones(page)).toHaveText([/Test phone\s*stack-phone.*Since .*Revoke…/, /stack-old-phone.*None/])
  await expect(phones(page).nth(1).getByRole('button')).toHaveCount(0)
})

test('revokes an upload key only after confirming, saying what the phone does next', async ({ page }) => {
  await page.goto('/settings')
  await phones(page).first().getByRole('button', { name: 'Revoke…' }).click()
  const dialog = page.getByRole('alertdialog', { name: "Revoke Test phone's upload key?" })
  await expect(dialog).toContainText('registers a new key the next time you sign out of the app and back in')
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  expect(api.writes).toEqual([])

  await phones(page).first().getByRole('button', { name: 'Revoke…' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Revoke' }).click()
  await expect(phones(page).first()).toContainText('None')
  await expect(phones(page).first().getByRole('button')).toHaveCount(0)
  await expect(page.getByRole('status').filter({ hasText: "Revoked Test phone's upload key" })).toBeVisible()
  expect(api.writes).toEqual([{ method: 'DELETE', path: '/devices/stack-phone/upload-key', body: undefined }])
})

test('a revoke that fails stays in the dialog with the reason', async ({ page }) => {
  await page.route('**/api/app/devices/*/upload-key', (r) => r.fulfill({ status: 500, contentType: 'application/json', body: '{"detail":"boom"}' }))
  await page.goto('/settings')
  await phones(page).first().getByRole('button', { name: 'Revoke…' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Revoke' }).click()
  await expect(page.getByRole('alertdialog')).toContainText('boom')
  await expect(page.getByRole('alertdialog').getByRole('button', { name: 'Revoke' })).toBeEnabled()
})

test('no phones yet says how one appears', async ({ page }) => {
  await page.route('**/api/app/devices', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '[]' }))
  await page.goto('/settings')
  await expect(page.getByText('No phones yet')).toBeVisible()
})

test('a phone list that fails to load can be retried', async ({ page }) => {
  let fail = true
  await page.route('**/api/app/devices', (r) => (fail
    ? r.fulfill({ status: 500, contentType: 'application/json', body: '{"detail":"boom"}' }) : r.fallback()))
  await page.goto('/settings')
  await expect(page.getByText("Couldn't load your phones")).toBeVisible()
  fail = false
  await page.getByRole('button', { name: 'Try again' }).click()
  await expect(phones(page)).toHaveCount(2)
})
