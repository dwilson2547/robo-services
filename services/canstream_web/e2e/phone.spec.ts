import { type Locator, type Page, expect, test } from '@playwright/test'

import { standard } from './support'

// a phone held upright: rows become cards, and nothing is pushed off the side
test.use({ viewport: { width: 390, height: 844 } })

test.beforeEach(async ({ page }) => {
  await standard(page)
})

const sideways = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)

/** Wholly between the phone's left and right edges, wherever it is down the page. */
async function within(page: Page, what: Locator) {
  const box = (await what.boundingBox())!
  expect(box.x).toBeGreaterThanOrEqual(0)
  expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize()!.width)
}

test('each drive is a card with its values labelled, and empty ones left out', async ({ page }) => {
  await page.goto('/')
  const cards = page.locator('table.drives tbody tr')
  await expect(cards).toHaveCount(4)
  expect(await sideways(page)).toBe(0)
  const value = (card: number, label: string) => cards.nth(card).locator(`td[data-label="${label}"]`)
  for (const label of ['Distance', 'Road', 'Data', 'Shared with']) {
    await expect(value(1, label)).toBeVisible()
    await within(page, value(1, label))
  }
  // the drive that is still recording has no numbers yet
  await expect(value(0, 'Data')).toBeVisible()
  await expect(value(0, 'Distance')).toBeHidden()
  await cards.nth(1).click()
  await expect(page).toHaveURL(/\/drives\/stack-a$/)
})

test('sharing: every button is in reach, on the page and in the dialog', async ({ page }) => {
  await page.goto('/sharing')
  for (const name of ['Change', 'Remove', 'Hide from my list', 'Add a zone', 'Edit', 'Delete']) {
    await within(page, page.getByRole('button', { name, exact: true }))
  }
  expect(await sideways(page)).toBe(0)
  await page.goto('/drives/stack-a')
  await page.getByRole('button', { name: 'Share', exact: true }).click()
  const dialog = page.getByRole('dialog')
  await within(page, dialog)
  await within(page, dialog.getByRole('button', { name: 'Remove' }))
  await within(page, dialog.getByRole('button', { name: 'Share', exact: true }))
})

test('settings: the phones and their revoke button fit', async ({ page }) => {
  await page.goto('/settings')
  await within(page, page.getByRole('button', { name: 'Revoke…' }))
  expect(await sideways(page)).toBe(0)
})

test('the navigation shows every page without scrolling it', async ({ page }) => {
  await page.goto('/')
  for (const link of await page.getByRole('navigation', { name: 'Main' }).getByRole('link').all()) await within(page, link)
})
