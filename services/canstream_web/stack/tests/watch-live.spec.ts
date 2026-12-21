// Watching drives as they are recorded, in the real stack: stack/seed/record.py writes a second of
// data every second, as production does, and everything between it and the page is real (the
// registry's stream, the nginx in front of it, a sign-in good for 40 s). Runs after stack.spec.ts,
// which counts the seeded drives.
import { spawn } from 'node:child_process'
import path from 'node:path'

import { type Page, expect, test } from '@playwright/test'

import { blankTiles } from '../../e2e/support'
import { HOME, asUser, metres, otherBrowser } from './people'

const STACK = path.join(path.dirname(new URL(import.meta.url).pathname), '..')

/** Run stack/seed/record.py in the registry's container; resolves when it is done. */
function record(...args: string[]): Promise<void> {
  const child = spawn('docker', ['compose', 'exec', '-T', '-e', 'PYTHONPATH=/app', 'registry', 'python', '/stack/seed/record.py', ...args],
    { cwd: STACK, stdio: 'inherit' })
  return new Promise((resolve, reject) => {
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`record.py ${args.join(' ')} exited with ${code}`))))
  })
}

interface Start { columns: string[]; rows: number[][]; withheld: boolean }

/** The drive so far, as the registry sends it to whoever is signed in on this page. */
const soFar = (page: Page, id: string): Promise<Start> => page.evaluate(async (drive) => {
  const { accessToken } = JSON.parse(localStorage.getItem('canstream.auth')!)
  const stop = new AbortController()
  const res = await fetch(`/api/app/sessions/${drive}/live`, { headers: { Authorization: `Bearer ${accessToken}` }, signal: stop.signal })
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader()
  let text = ''
  while (!text.includes('\n\n')) text += (await reader.read()).value
  stop.abort()
  return JSON.parse(text.split('\n\n')[0].split('data: ')[1])
}, id)

const live = (page: Page) => page.getByRole('region', { name: 'Live now' })

test.beforeEach(async ({ page, request }) => {
  await blankTiles(page)
  await asUser(request, 'driver')
})

test('a drive is followed second by second, through a gap and a renewed sign-in, to its end', async ({ page }) => {
  test.setTimeout(150_000)
  await page.goto('/')
  await expect(live(page)).toBeVisible()  // the seeded one
  const recorded = record('drive', 'stack-live', '--so-far', '20', '--seconds', '80', '--gap', '35', '26')
  // it turns up on its own, in the strip and in the list
  const card = live(page).locator('a[href="/drives/stack-live"]')
  await expect(card).toBeVisible({ timeout: 25_000 })
  await expect(page.locator('table.drives tbody tr').first()).toContainText('Recording')
  await card.click()

  // new seconds come one at a time, not in lumps a buffer let go: count the distance's changes
  const distance = page.getByTestId('live-distance')
  await expect(distance).toBeVisible()
  await page.evaluate(() => {
    const seen = ((window as unknown as { seen: string[] }).seen = [] as string[])
    const line = document.querySelector('[data-testid="live-distance"]')!
    new MutationObserver(() => seen.push(line.textContent!)).observe(line, { characterData: true, subtree: true, childList: true })
  })
  const banner = page.getByText(/No new data for/)
  await expect(banner).toBeVisible({ timeout: 45_000 })
  await expect(banner).toHaveCount(0, { timeout: 20_000 })
  const beforeTheEnd = await distance.innerText()
  await recorded
  const changes = await page.evaluate(() => (window as unknown as { seen: string[] }).seen)
  expect(changes.length).toBeGreaterThan(10)
  expect(parseFloat(changes[changes.length - 1])).toBeGreaterThan(parseFloat(beforeTheEnd) - 0.01)
  // 80 s in all: longer than a sign-in lasts here, and the page never lost its connection
  await expect(page.getByText(/Connection lost/)).toHaveCount(0)
  await expect(page.getByTestId('link-card')).toContainText('Connected')

  await record('end', 'stack-live')
  // the page turns into the drive's own, with what drive-summary makes of it (within seconds here)
  await expect(page.getByTestId('summary-card')).toContainText('mi', { timeout: 30_000 })
  await expect(page.getByRole('heading', { level: 1 })).not.toContainText('on the road now')
  await expect(page.locator('table.moments tbody tr').first()).toBeVisible()
})

test('someone else watches from where the car leaves a private place, until it is no longer shared', async ({ page, browser, request }) => {
  test.setTimeout(150_000)
  const other = await otherBrowser(browser, request)
  const recorded = record('drive', 'stack-home', '--so-far', '5', '--seconds', '80', '--from-home')
  await page.goto('/')
  await live(page).locator('a[href="/drives/stack-home"]').click({ timeout: 25_000 })
  await expect(page.locator('.car-mark')).toBeVisible()  // its owner sees it from the start
  await page.getByRole('button', { name: 'Share live view' }).click()
  await page.getByRole('combobox', { name: 'People' }).fill('other')
  await expect(page.getByRole('listbox', { name: 'People' }).getByRole('option')).toHaveCount(1)
  await page.keyboard.press('Enter')
  await page.getByRole('dialog').getByRole('button', { name: 'Share', exact: true }).click()
  await expect(page.locator('.toast')).toContainText('Shared with Other Driver')

  await other.goto('/drives/stack-home')
  await expect(other.getByRole('heading', { level: 1 })).toContainText("Test Driver's Test car")
  await expect(other.getByText('Nothing to show yet')).toBeVisible()
  expect(await soFar(other, 'stack-home')).toMatchObject({ rows: [], withheld: true })
  await expect(page.locator('.page-head')).toContainText('Other Driver is watching', { timeout: 15_000 })

  // out of the zone: the car appears, and nothing from inside it was sent
  await expect(other.locator('.car-mark')).toBeVisible({ timeout: 40_000 })
  const { columns, rows } = await soFar(other, 'stack-home')
  const [lat, lon] = ['lat', 'lon'].map((c) => columns.indexOf(c))
  expect(rows.length).toBeGreaterThan(0)
  for (const r of rows) expect(metres([r[lat], r[lon]], HOME.at)).toBeGreaterThan(HOME.reach)

  await page.getByRole('button', { name: 'Remove' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Remove' }).click()
  await expect(other.getByText("This drive isn't shared with you any more")).toBeVisible({ timeout: 15_000 })
  await expect(other.getByTestId('route-map')).toHaveCount(0)
  await other.context().close()
  await recorded
  await record('end', 'stack-home')
})
