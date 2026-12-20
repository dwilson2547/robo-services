import { type Page, expect, test } from '@playwright/test'

import { type ApiState, fixture, standard } from './support'

let api: ApiState

test.beforeEach(async ({ page }) => {
  api = await standard(page)
})

const rows = (page: Page) => page.locator('.track-list > li')

test('lists the tracks by name with their outline and what is known', async ({ page }) => {
  await page.goto('/tracks')
  await expect(rows(page)).toHaveText([/Other Oval\s*no start line/, /Test Circuit\s*added by you · start line set/])
  await expect(rows(page).nth(1).locator('svg.outline polyline')).toHaveCount(1)
})

test('nearest first asks the browser where it is and sends that', async ({ page, context }) => {
  await context.grantPermissions(['geolocation'])
  await context.setGeolocation({ latitude: 10.0, longitude: 20.0 })
  const asked: string[] = []
  page.on('request', (r) => r.url().includes('/api/app/tracks') && asked.push(r.url()))
  await page.route('**/api/app/tracks?*', (r) => r.fulfill({ status: 200, contentType: 'application/json',
    body: JSON.stringify(fixture<{ name: string }[]>('tracks').reverse().map((t, i) => ({ ...t, distance_km: 1.7 + i * 46 }))) }))
  await page.goto('/tracks')
  await page.getByRole('button', { name: 'Nearest first' }).click()
  await expect(rows(page).first()).toContainText('Test Circuit')
  await expect(rows(page).first()).toContainText('1.06 mi away')
  expect(asked.some((u) => u.includes('lat=10') && u.includes('lon=20'))).toBe(true)
  await expect(page.getByRole('button', { name: 'Nearest first' })).toHaveAttribute('aria-pressed', 'true')
})

test('a refused location says how to go on', async ({ page }) => {
  await page.goto('/tracks')
  // no geolocation permission granted: the browser refuses
  await page.getByRole('button', { name: 'Nearest first' }).click()
  await expect(page.getByRole('alert')).toContainText('search by ZIP')
  await expect(rows(page)).toHaveCount(2)
})

test('no tracks yet points at the search', async ({ page }) => {
  await page.route('**/api/app/tracks', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '[]' }))
  await page.goto('/tracks')
  await expect(page.getByText('No tracks yet')).toBeVisible()
  await expect(page.locator('.state').getByRole('link', { name: 'Find tracks' })).toBeVisible()
})

test('a track list that fails to load can be retried', async ({ page }) => {
  let fail = true
  await page.route('**/api/app/tracks', (r) => (fail
    ? r.fulfill({ status: 502, contentType: 'application/json', body: '{"detail":"upstream down"}' }) : r.fallback()))
  await page.goto('/tracks')
  await expect(page.getByText("Couldn't load the tracks")).toBeVisible()
  fail = false
  await page.getByRole('button', { name: 'Try again' }).click()
  await expect(rows(page)).toHaveCount(2)
})

test('opens a track: its outline and start line on the map, and its details', async ({ page }) => {
  await page.goto('/tracks')
  await rows(page).filter({ hasText: 'Test Circuit' }).click()
  await expect(page).toHaveURL(/\/tracks\/1$/)
  await expect(page.getByRole('heading', { name: 'Test Circuit' })).toBeVisible()
  // the outline and the start line drawn
  await expect(page.getByTestId('track-map').locator('path.leaflet-interactive')).toHaveCount(2)
  await expect(page.locator('dl.lines')).toContainText('Start lineSet')
  await expect(page.locator('dl.lines')).toContainText('SourceOpenStreetMap, added by you')
})

test('an unknown track says so', async ({ page }) => {
  await page.goto('/tracks/999')
  await expect(page.getByText('No such track')).toBeVisible()
})

test.describe('find', () => {
  const zip = (page: Page) => page.getByRole('textbox', { name: 'US ZIP code' })

  test('searches by ZIP, and adds a found track', async ({ page }) => {
    await page.goto('/tracks/find')
    await page.getByRole('button', { name: 'By ZIP' }).click()
    await zip(page).fill('12a3')
    await expect(zip(page)).toHaveValue('123')
    await page.getByRole('button', { name: 'Search' }).click()
    await expect(page.getByText('A 5-digit US ZIP code')).toBeVisible()
    expect(api.writes).toEqual([])

    await zip(page).fill('00000')
    await page.getByRole('button', { name: '50 mi' }).click()
    await page.getByRole('button', { name: 'Search' }).click()
    await expect(page.getByRole('heading', { name: '2 found around ZIP 00000' })).toBeVisible()
    expect(api.writes[0]).toEqual({ method: 'POST', path: '/tracks/discover', body: { zip: '00000', radius_m: 80467 } })
    const found = rows(page)
    await expect(found.filter({ hasText: 'Test Circuit' })).toContainText('Added')
    await found.filter({ hasText: 'Found Raceway' }).getByRole('button', { name: 'Add' }).click()
    await expect(found.filter({ hasText: 'Found Raceway' })).toContainText('Added')
    await expect(page.getByRole('status').filter({ hasText: 'Added Found Raceway' })).toBeVisible()
    expect(api.writes[1]).toEqual({ method: 'POST', path: '/tracks/ingest', body: { token: 'test-search', selected_indices: [0] } })
  })

  test('searches near the browser\'s location', async ({ page, context }) => {
    await context.grantPermissions(['geolocation'])
    await context.setGeolocation({ latitude: 10.0, longitude: 20.0 })
    await page.goto('/tracks/find')
    await page.getByRole('button', { name: 'Search' }).click()
    await expect(page.getByRole('heading', { name: '2 found around ZIP 00000' })).toBeVisible()
    expect(api.writes[0].body).toEqual({ lat: 10, lon: 20, radius_m: 40234 })
  })

  test('says how long a search takes while it runs', async ({ page }) => {
    let release!: () => void
    const held = new Promise<void>((r) => { release = r })
    await page.route('**/api/app/tracks/discover', async (r) => { await held; await r.fallback() })
    await page.goto('/tracks/find')
    await page.getByRole('button', { name: 'By ZIP' }).click()
    await zip(page).fill('00000')
    await page.getByRole('button', { name: 'Search' }).click()
    await expect(page.getByText('Searching OpenStreetMap (this takes about half a minute)…')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Searching…' })).toBeDisabled()
    release()
    await expect(page.getByRole('heading', { name: /found around/ })).toBeVisible()
  })

  test('nothing found says where and how far it looked, in the chosen units', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('canstream.units', 'metric'))
    await page.route('**/api/app/tracks/discover', (r) => r.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ ...fixture<object>('discover'), candidates: [] }) }))
    await page.goto('/tracks/find')
    await page.getByRole('button', { name: 'By ZIP' }).click()
    await zip(page).fill('00000')
    await page.getByRole('button', { name: '160 km' }).click()
    await page.getByRole('button', { name: 'Search' }).click()
    await expect(page.getByRole('heading', { name: 'No tracks in OpenStreetMap within 160 km of ZIP 00000' })).toBeVisible()
  })

  test('a ZIP the server doesn\'t know, or OpenStreetMap down, is shown under the form', async ({ page }) => {
    let answer = { status: 404, detail: 'ZIP 00000 not found' }
    await page.route('**/api/app/tracks/discover', (r) => r.fulfill({ status: answer.status, contentType: 'application/json',
      body: JSON.stringify({ detail: answer.detail }) }))
    await page.goto('/tracks/find')
    await page.getByRole('button', { name: 'By ZIP' }).click()
    await zip(page).fill('00000')
    await page.getByRole('button', { name: 'Search' }).click()
    await expect(page.getByRole('alert')).toHaveText('ZIP 00000 not found')
    answer = { status: 502, detail: 'OpenStreetMap search unavailable; try again shortly' }
    await page.getByRole('button', { name: 'Search' }).click()
    await expect(page.getByRole('alert')).toHaveText('OpenStreetMap search unavailable; try again shortly')
  })

  test('adding from an expired search says to search again', async ({ page }) => {
    await page.route('**/api/app/tracks/ingest', (r) => r.fulfill({ status: 410, contentType: 'application/json',
      body: '{"detail":"search expired"}' }))
    await page.goto('/tracks/find')
    await page.getByRole('button', { name: 'By ZIP' }).click()
    await zip(page).fill('00000')
    await page.getByRole('button', { name: 'Search' }).click()
    await rows(page).filter({ hasText: 'Found Raceway' }).getByRole('button', { name: 'Add' }).click()
    await expect(rows(page).filter({ hasText: 'Found Raceway' })).toContainText('This search has expired. Search again to add it.')
    await expect(rows(page).filter({ hasText: 'Found Raceway' }).getByRole('button', { name: 'Add' })).toBeEnabled()
  })
})
