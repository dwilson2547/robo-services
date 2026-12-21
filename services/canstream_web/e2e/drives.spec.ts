import { expect, test } from '@playwright/test'

import { fixture, standard } from './support'

test.beforeEach(async ({ page }) => {
  await standard(page)
})

test('lists the drives with their numbers, road and data state', async ({ page }) => {
  await page.goto('/')
  const rows = page.locator('table.drives tbody tr')
  // your three, and the one shared with you
  await expect(rows).toHaveCount(4)
  await expect(rows.nth(0)).toContainText('Recording')
  await expect(rows.nth(1)).toContainText('2.39 mi')
  await expect(rows.nth(1)).toContainText('Complete')
  await expect(rows.nth(1).getByRole('img', { name: /^Road: \d+% Smooth/ })).toBeVisible()
  // a drive none of whose data arrived is never summarised: no "yet"
  await expect(rows.nth(2)).toContainText('Nothing arrived')
  await expect(rows.nth(2)).not.toContainText('no summary yet')
  await expect(page.getByText("That's every drive.")).toBeVisible()
})

test('opens a drive from its row', async ({ page }) => {
  await page.goto('/')
  await page.locator('table.drives tbody tr').nth(1).click()
  await expect(page).toHaveURL(/\/drives\/stack-a$/)
  await expect(page.getByRole('heading', { level: 1 })).toContainText('2026')
})

test('filters by car from a searchable list, and says so when a car has none', async ({ page }) => {
  await page.goto('/')
  const asked: string[] = []
  page.on('request', (r) => r.url().includes('/api/app/sessions') && asked.push(r.url()))
  const car = page.getByRole('combobox', { name: 'Car' })
  await car.click()
  await car.fill('second')
  await expect(page.getByRole('option')).toHaveText(['Second car'])
  await page.keyboard.press('Enter')
  await expect(page).toHaveURL(/\?car=2$/)
  await expect(page.getByText('No drives in Second car')).toBeVisible()
  expect(asked.some((u) => u.includes('vehicle_id=2'))).toBe(true)
  await page.getByRole('button', { name: 'Show all cars' }).click()
  await expect(page.locator('table.drives tbody tr')).toHaveCount(4)
})

test('loads older drives a page at a time', async ({ page }) => {
  const one = fixture<object[]>('sessions')[1]
  const drive = (i: number) => ({ ...one, source_session: `d${i}` })
  await page.route('**/api/app/sessions?*', (route) => {
    const offset = Number(new URL(route.request().url()).searchParams.get('offset'))
    const rows = offset === 0 ? Array.from({ length: 30 }, (_, i) => drive(i)) : [drive(30), drive(31)]
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify(rows) })
  })
  await page.goto('/')
  await expect(page.locator('table.drives tbody tr')).toHaveCount(30)
  await page.getByRole('button', { name: 'Load older drives' }).click()
  await expect(page.locator('table.drives tbody tr')).toHaveCount(32)
  await expect(page.getByText("That's every drive.")).toBeVisible()
})

test('a list that fails to load says why and tries again', async ({ page }) => {
  let fail = true
  await page.route('**/api/app/sessions?*', (route) =>
    fail ? route.fulfill({ status: 503, contentType: 'application/json', body: '{"detail":"database unavailable"}' })
      : route.fallback())
  await page.goto('/')
  await expect(page.getByRole('alert')).toContainText('database unavailable')
  fail = false
  await page.getByRole('button', { name: 'Try again' }).click()
  await expect(page.locator('table.drives tbody tr')).toHaveCount(4)
})

test('an unreachable server is named as such, not as a sign-out', async ({ page }) => {
  await page.route('**/api/app/me', (route) => route.abort('connectionrefused'))
  await page.goto('/')
  await expect(page.getByRole('alert')).toContainText("Can't reach the server")
  await expect(page).toHaveURL('http://localhost:4173/')
})

test('a page of older drives that arrives after a car change is dropped', async ({ page }) => {
  const one = fixture<{ vehicle_id: number | null }[]>('sessions')[1]
  let releaseOlder: () => void = () => {}
  const olderAsked = new Promise<void>((asked) => {
    void page.route('**/api/app/sessions?*', async (route) => {
      const q = new URL(route.request().url()).searchParams
      if (q.get('vehicle_id')) return route.fulfill({ contentType: 'application/json', body: '[]' })
      if (Number(q.get('offset')) === 0) {
        const rows = Array.from({ length: 30 }, (_, i) => ({ ...one, source_session: `d${i}` }))
        return route.fulfill({ contentType: 'application/json', body: JSON.stringify(rows) })
      }
      asked()
      await new Promise<void>((release) => { releaseOlder = release })
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify([{ ...one, source_session: 'old' }]) })
    })
  })
  await page.goto('/')
  await page.getByRole('button', { name: 'Load older drives' }).click()
  await olderAsked
  const car = page.getByRole('combobox', { name: 'Car' })
  await car.click()
  await car.fill('second')
  await page.keyboard.press('Enter')
  await expect(page.getByText('No drives in Second car')).toBeVisible()
  const answered = page.waitForResponse((r) => r.url().includes('offset=30'))
  releaseOlder()
  await answered
  await expect(page.getByText('No drives in Second car')).toBeVisible()
  await expect(page.locator('table.drives tbody tr')).toHaveCount(0)
})
