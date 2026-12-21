// The site against the real registry and drive-summary (stack/stack.sh up, freshly seeded), with
// the fake sign-in server: it signs in without a login screen, refreshes with rotation, and
// takes test controls (/control/*). Access lasts 40 s there (docker-compose.yml), so a sign-in
// really does run out within a test. The tests change the stack and run in order.
import { type APIRequestContext, type Browser, type Page, expect, test } from '@playwright/test'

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

test('signs in through the provider and lists the user\'s drives and the ones shared with them', async ({ page, request }) => {
  const before = await counts(request)
  await page.goto('/')
  await expect(rows(page)).toHaveCount(4)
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
  await expect(rows(page)).toHaveCount(4)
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
  await expect(rows(page)).toHaveCount(4)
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
  await expect(rows(page)).toHaveCount(4)
  const after = await counts(request)
  expect(after.refreshRejected).toBe(before.refreshRejected + 1)
  expect(after.authorize).toBe(before.authorize + 1)
  await expect(page).toHaveURL('/')
})

test('a sign-in that ends within a minute of starting stops at a prompt', async ({ page, request }) => {
  await page.goto('/')
  await expect(rows(page)).toHaveCount(4)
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
  await expect(rows(page)).toHaveCount(4)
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
  await expect(rows(page)).toHaveCount(4)
})

test('another user sees their own drives and the one shared with them, nothing else', async ({ page, request }) => {
  await asUser(request, 'other')
  await page.goto('/')
  await expect(page.getByRole('button', { name: 'Other Driver' })).toBeVisible()
  // stack-other and stack-shared are theirs; stack-a is the driver's, shared with them
  // newest first; the second column is the driver
  await expect(rows(page).locator('td:nth-child(2)')).toHaveText(['You', 'Test Driver', 'You'])
  await page.goto('/drives/stack-empty')
  await expect(page.getByText('Drive not found')).toBeVisible()
})

test('deleting a drive removes it from the registry', async ({ page }) => {
  await page.goto('/drives/stack-empty')
  await page.getByRole('button', { name: 'Delete drive' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete drive' }).click()
  await expect(page.getByText('Deleted the drive of')).toBeVisible()
  await expect(rows(page)).toHaveCount(3)
  await page.goto('/drives/stack-empty')
  await expect(page.getByText('Drive not found')).toBeVisible()
})

// plan step 2: Cars, Tracks and Settings against the real registry

const carField = (page: Page, name: string) => page.locator('.editor-pane').getByRole('textbox', { name, exact: true })

test('a car edited on the site is kept by the registry, and a save from the phone keeps its notes', async ({ page }) => {
  const errors: string[] = []
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()))
  await page.goto('/cars/1')
  await expect(carField(page, 'CAN filter')).toHaveValue('C9, 3E9')
  await carField(page, 'Notes').fill('Dongle under the dash')
  await carField(page, 'CAN filter').fill('c9 1e5')
  const dbc = page.getByRole('combobox', { name: /^DBC/ })
  await dbc.click()
  await dbc.fill('dbc b')
  await page.keyboard.press('Enter')
  await page.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByText('All changes saved')).toBeVisible()

  // a save as the phone app makes it: every field but notes (Vehicle.toJson)
  const bearer = await page.evaluate(() => JSON.parse(localStorage.getItem('canstream.auth')!).accessToken as string)
  const phoneSave = await page.request.put('/api/app/vehicles/1', {
    headers: { Authorization: `Bearer ${bearer}` },
    data: { name: 'Test car', year: 2020, make: 'Make', model: 'Model', can_filter: [0xc9, 0x1e5], dbc_id: 2 },
  })
  expect(phoneSave.status()).toBe(200)

  await page.reload()
  await expect(carField(page, 'Notes')).toHaveValue('Dongle under the dash')
  await expect(carField(page, 'CAN filter')).toHaveValue('C9, 1E5')
  await expect(dbc).toHaveValue('Test DBC B')
  expect(errors).toEqual([])
})

test('road-scale entries added and removed on the site are the registry\'s', async ({ page }) => {
  const rows = page.locator('table.scales tbody tr')
  await page.goto('/cars/1')
  await expect(rows).toHaveText([/×1\s*Always/])
  // a date after every seeded drive: nothing is re-rated, so the drive tests above stay as they are
  const add = page.locator('.scale-add')
  await add.getByRole('textbox', { name: 'Factor', exact: true }).fill('1.5')
  await add.getByRole('textbox', { name: 'From', exact: true }).fill('2030-01-01')
  await add.getByRole('textbox', { name: 'Note', exact: true }).fill('stack test')
  await add.getByRole('button', { name: 'Add' }).click()
  await expect(rows.first()).toContainText('×1.5')
  await page.reload()
  await expect(rows).toHaveText([/×1\.5\s*Jan 1, 2030\s*stack test/, /×1\s*Before that/])

  await page.getByRole('button', { name: 'Remove…' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Remove' }).click()
  await expect(rows).toHaveText([/×1\s*Always/])
  await page.reload()
  await expect(rows).toHaveText([/×1\s*Always/])
})

test('the seeded tracks come from the registry, outline and start line', async ({ page }) => {
  await page.goto('/tracks')
  const rows = page.locator('.track-list > li')
  await expect(rows).toHaveText([/Other Oval\s*no start line/, /Test Circuit\s*added by you · start line set/])
  await rows.filter({ hasText: 'Test Circuit' }).click()
  await expect(page.getByTestId('track-map').locator('path.leaflet-interactive')).toHaveCount(2)
})

test('revoking a phone\'s upload key on the site removes it from the registry', async ({ page }) => {
  const phones = page.locator('table.devices tbody tr')
  await page.goto('/settings')
  // only the driver's phones, never the other user's
  await expect(phones).toHaveText([/Test phone.*Since/, /stack-old-phone.*None/])
  await phones.first().getByRole('button', { name: 'Revoke…' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Revoke' }).click()
  await expect(phones.first()).toContainText('None')
  await page.reload()
  await expect(phones.first()).toContainText('None')
})

// plan step 3: sharing between two people, each in their own browser

/** A second browser signed in as the other user; the next sign-in is the driver's again. */
async function otherBrowser(browser: Browser, request: APIRequestContext): Promise<Page> {
  await asUser(request, 'other')
  const page = await (await browser.newContext()).newPage()
  await blankTiles(page)
  await page.goto('/')
  await expect(page.getByRole('button', { name: 'Other Driver' })).toBeVisible()
  await asUser(request, 'driver')
  return page
}

/** Open a drive and return the route the registry sent for it: [seconds, lat, lon] per point. */
async function routeOf(page: Page, id: string): Promise<[number, number, number][]> {
  const answer = page.waitForResponse((r) => r.url().endsWith(`/sessions/${id}/track`) && r.status() === 200)
  await page.goto(`/drives/${id}`)
  const { columns, rows: points } = await (await answer).json() as { columns: string[]; rows: number[][] }
  const [s, lat, lon] = ['s', 'lat', 'lon'].map((c) => columns.indexOf(c))
  return points.map((p) => [p[s], p[lat], p[lon]])
}

/** Metres between two nearby points: good to centimetres over the few hundred metres checked here. */
function metres([lat1, lon1]: [number, number], [lat2, lon2]: [number, number]): number {
  const perDeg = 111_195
  return Math.hypot((lat2 - lat1) * perDeg, (lon2 - lon1) * perDeg * Math.cos((lat1 * Math.PI) / 180))
}

// the seed's privacy zones (stack/seed/seed.py), each round its owner's start
const HOME = { at: [10, 20] as [number, number], reach: 200 }
const OTHER_HOME = { at: [10.02, 20.02] as [number, number], reach: 150 }

test('a drive someone shares is read without the places they keep private, and can\'t be changed', async ({ page, browser, request }) => {
  const other = await otherBrowser(browser, request)
  const whole = await routeOf(other, 'stack-shared')
  const seen = await routeOf(page, 'stack-shared')
  await expect(page.getByText('Shared by Other Driver')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Delete drive' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Share', exact: true })).toHaveCount(0)
  // the owner sees it from the start; the viewer from where it leaves the zone, and then all of it
  expect(metres([whole[0][1], whole[0][2]], OTHER_HOME.at)).toBeLessThan(5)
  expect(seen.length).toBeLessThan(whole.length)
  for (const [, lat, lon] of seen) expect(metres([lat, lon], OTHER_HOME.at)).toBeGreaterThan(OTHER_HOME.reach)
  expect(seen).toEqual(whole.slice(whole.length - seen.length))
  await other.context().close()
})

test('stopping and starting to share takes effect at once for the other person', async ({ page, browser, request }) => {
  const other = await otherBrowser(browser, request)
  await routeOf(other, 'stack-a')
  await expect(other.getByText('Shared by Test Driver')).toBeVisible()

  await page.goto('/drives/stack-a')
  await page.getByRole('button', { name: 'Share', exact: true }).click()
  const access = page.getByRole('region', { name: 'Who has access' })
  await access.getByRole('button', { name: 'Remove' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Remove' }).click()
  await expect(access.getByRole('listitem')).toHaveCount(1)
  await other.reload()
  await expect(other.getByText('Drive not found')).toBeVisible()
  await other.goto('/?whose=shared')
  await expect(other.getByText('Nobody has shared a drive with you yet')).toBeVisible()

  // back, found by name, for a week
  await page.getByRole('combobox', { name: 'People' }).fill('other dr')
  await expect(page.getByRole('listbox', { name: 'People' }).getByRole('option')).toHaveText([/Other Driver\s*other@example\.com/])
  await page.keyboard.press('Enter')
  await page.getByRole('combobox', { name: 'Ends' }).selectOption('7d')
  await page.getByRole('dialog').getByRole('button', { name: 'Share', exact: true }).click()
  await expect(page.locator('.toast')).toContainText('Shared with Other Driver')
  await expect(access).toContainText('Other Driver')
  const seen = await routeOf(other, 'stack-a')
  for (const [, lat, lon] of seen) expect(metres([lat, lon], HOME.at)).toBeGreaterThan(HOME.reach)
  await other.context().close()
})

test('a car shared from its page brings the other person its drives', async ({ page, browser, request }) => {
  const other = await otherBrowser(browser, request)
  await other.goto('/?whose=shared')
  await expect(rows(other)).toHaveCount(1)
  await page.goto('/cars/1')
  const sharing = page.getByRole('region', { name: 'Sharing', exact: true })
  await sharing.getByRole('button', { name: 'Share' }).click()
  await page.getByRole('combobox', { name: 'People' }).fill('other@')
  await expect(page.getByRole('listbox', { name: 'People' }).getByRole('option')).toHaveCount(1)
  await page.keyboard.press('Enter')
  await page.getByRole('dialog').getByRole('button', { name: 'Share', exact: true }).click()
  await expect(page.getByRole('region', { name: 'Who has access' })).toContainText('Other Driver')
  await other.reload()
  // the drive already shared, now by the car too; the one still recording only with live view
  await expect(rows(other)).toHaveCount(1)
  await other.goto('/drives/stack-rec')
  await expect(other.getByText('Drive not found')).toBeVisible()
  await page.goto('/sharing')
  const carShare = page.getByRole('region', { name: 'Shared by you' }).getByRole('row', { name: /Every drive of Test car/ })
  await carShare.getByRole('button', { name: 'Change' }).click()
  await page.getByRole('checkbox', { name: /Let them watch while you drive/ }).check()
  await page.getByRole('dialog').getByRole('button', { name: 'Save' }).click()
  await expect(carShare).toContainText('Yes')
  await other.goto('/?whose=shared')
  await expect(rows(other)).toHaveCount(2)
  await page.goto('/cars/1')
  await sharing.getByRole('button', { name: 'Remove' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Remove' }).click()
  await expect(sharing).toContainText('Not shared with anyone.')
  await other.reload()
  await expect(rows(other)).toHaveCount(1)
  await other.context().close()
})

test('a zone added or deleted changes what the other person sees of past drives', async ({ page, browser, request }) => {
  const other = await otherBrowser(browser, request)
  const own = await routeOf(page, 'stack-a')
  const before = await routeOf(other, 'stack-a')
  expect(before.length).toBeLessThan(own.length)

  await page.goto('/sharing')
  const zones = page.getByRole('region', { name: 'Privacy zones' })
  await expect(zones.getByRole('listitem')).toHaveText([/Home/])
  await zones.getByRole('button', { name: 'Delete' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete zone' }).click()
  await expect(zones).toContainText('No privacy zones')
  expect(await routeOf(other, 'stack-a')).toEqual(own)

  // the first zone starts where the latest drive began: the same place
  await zones.getByRole('button', { name: 'Add a zone' }).click()
  await expect(zones.getByRole('textbox', { name: 'Name' })).toHaveValue('Home')
  await zones.getByRole('slider').fill('200')
  await zones.getByRole('button', { name: 'Save zone' }).click()
  await expect(zones.getByRole('listitem')).toHaveText([/Home/])
  const after = await routeOf(other, 'stack-a')
  for (const [, lat, lon] of after) expect(metres([lat, lon], HOME.at)).toBeGreaterThan(HOME.reach - 10)
  expect(after.length).toBeLessThan(own.length)
  // the owner still sees all of it
  expect(await routeOf(page, 'stack-a')).toEqual(own)
  await other.context().close()
})

test('hiding a share takes it out of the drives list until it\'s shown again', async ({ page }) => {
  await page.goto('/sharing')
  const theirs = page.getByRole('region', { name: 'Shared with you' })
  await theirs.getByRole('button', { name: 'Hide from my list' }).click()
  await expect(theirs).toContainText('Everything shared with you is hidden')
  await page.goto('/?whose=shared')
  await expect(page.getByText('Nobody has shared a drive with you yet')).toBeVisible()
  await page.goto('/sharing')
  await theirs.getByRole('checkbox', { name: 'Show 1 hidden' }).check()
  await theirs.getByRole('button', { name: 'Show again' }).click()
  await expect(theirs.getByRole('button', { name: 'Hide from my list' })).toBeVisible()
  await page.goto('/?whose=shared')
  await expect(rows(page)).toHaveCount(1)
})
