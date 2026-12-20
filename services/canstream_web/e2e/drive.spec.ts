import { expect, test } from '@playwright/test'

import { standard } from './support'

test.beforeEach(async ({ page }) => {
  await standard(page)
})

test('the map, timeline and moments share one cursor', async ({ page }) => {
  await page.goto('/drives/stack-a')
  await expect(page.getByTestId('route-map')).toBeVisible()
  await expect(page.getByTestId('readout')).toContainText('Click the route or the timeline')
  // a moment from the list: the readout and the timeline cursor go to it
  await page.locator('table.moments tbody tr', { hasText: 'Road hit' }).click()
  // everything the second has, as the phone shows it
  await expect(page.getByTestId('readout')).toHaveText(
    '40s into the drive · 34.2 mph · 2510 rpm · throttle 14% · gear 4 · brake off · speeding up 0.00 g · turning right 0.00 g · Road 1 of 5 · Smooth')
  // a vertical line has no width, which Playwright counts as hidden: check it is drawn
  await expect(page.getByTestId('timeline-cursor')).toBeAttached()
  await expect(page.locator('table.moments tbody tr[aria-selected="true"]')).toContainText('Road hit')
  // the keyboard steps the cursor a second at a time, ten with Shift
  await page.getByRole('slider', { name: 'Drive timeline' }).focus()
  await page.keyboard.press('ArrowRight')
  await expect(page.getByTestId('readout')).toContainText('41s into the drive')
  await page.keyboard.press('Shift+ArrowRight')
  await expect(page.getByTestId('readout')).toContainText('51s into the drive')
})

test('the route colours by any measure the drive has, with its legend', async ({ page }) => {
  await page.goto('/drives/stack-a')
  await expect(page.getByTestId('legend')).toContainText('20–40')
  await page.getByRole('button', { name: 'Road', exact: true }).click()
  await expect(page.getByTestId('legend')).toContainText('Very rough')
  await expect(page.getByTestId('legend')).toContainText('not rated')
})

test('the summary, road and g-force cards show the drive', async ({ page }) => {
  await page.goto('/drives/stack-a')
  await expect(page.getByTestId('summary-card')).toContainText('2.39 mi')
  await expect(page.getByTestId('road-card')).toContainText('Smooth')
  // the fixture's braking peak is drive-summary's -0.449: shown as braking of 0.45 g, no minus
  await expect(page.getByTestId('gforce-card')).toContainText('Braking0.45 g')
  await expect(page.getByTestId('details-card')).toContainText('Road hits')
  await expect(page.getByTestId('details-card')).toContainText('braking 0.45 g,')
})

test('a recording drive shows what has arrived and cannot be deleted', async ({ page }) => {
  await page.goto('/drives/stack-rec')
  await expect(page.getByText('Still recording.')).toBeVisible()
  await expect(page.getByText('Summary not ready yet')).toBeVisible()
  await expect(page.getByTestId('route-map')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Delete drive' })).toBeDisabled()
})

test('a drive none of whose data arrived says so', async ({ page }) => {
  await page.goto('/drives/stack-empty')
  await expect(page.getByText("None of this drive's data has reached the server yet.")).toBeVisible()
  await expect(page.getByText('No route for this drive')).toBeVisible()
  await expect(page.getByText('No summary', { exact: true })).toBeVisible()
})

test('another user\'s drive, or a deleted one, is not found', async ({ page }) => {
  await page.goto('/drives/someone-elses')
  await expect(page.getByText('Drive not found')).toBeVisible()
  await page.getByRole('link', { name: 'Go to your drives' }).click()
  await expect(page).toHaveURL('http://localhost:4173/')
})

test('a route that fails to load can be retried while the rest of the page works', async ({ page }) => {
  let fail = true
  await page.route('**/api/app/sessions/stack-a/track', (route) =>
    fail ? route.fulfill({ status: 500, body: 'boom' }) : route.fallback())
  await page.goto('/drives/stack-a')
  await expect(page.getByText("Can't load the route")).toBeVisible()
  await expect(page.getByTestId('summary-card')).toContainText('2.39 mi')
  fail = false
  await page.getByRole('button', { name: 'Try again' }).click()
  await expect(page.getByTestId('route-map')).toBeVisible()
})

test('deleting asks first, then goes back to the list', async ({ page }) => {
  await page.goto('/drives/stack-a')
  await page.getByRole('button', { name: 'Delete drive' }).click()
  const dialog = page.getByRole('alertdialog', { name: 'Delete this drive?' })
  await expect(dialog).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  const deletes: string[] = []
  page.on('request', (r) => r.method() === 'DELETE' && deletes.push(r.url()))
  await page.getByRole('button', { name: 'Delete drive' }).click()
  await dialog.getByRole('button', { name: 'Delete drive' }).click()
  await expect(page).toHaveURL('http://localhost:4173/')
  await expect(page.getByText('Deleted the drive of')).toBeVisible()
  expect(deletes).toEqual(['http://localhost:4173/api/app/sessions/stack-a'])
})

test('a refused delete keeps the dialog open with the reason', async ({ page }) => {
  await page.route('**/api/app/sessions/stack-a', (route) =>
    route.request().method() === 'DELETE'
      ? route.fulfill({ status: 503, contentType: 'application/json', body: '{"detail":"telemetry store unavailable"}' })
      : route.fallback())
  await page.goto('/drives/stack-a')
  await page.getByRole('button', { name: 'Delete drive' }).click()
  const dialog = page.getByRole('alertdialog')
  await dialog.getByRole('button', { name: 'Delete drive' }).click()
  await expect(dialog.getByRole('alert')).toContainText("couldn't be deleted, so nothing was")
  await expect(page).toHaveURL(/\/drives\/stack-a$/)
})
