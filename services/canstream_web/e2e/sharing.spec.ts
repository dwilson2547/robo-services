import { type Page, expect, test } from '@playwright/test'

import { type ApiState, type MockShare, standard } from './support'

let api: ApiState

const SAM = { id: 9, name: 'Sam Kay', email: null }

test.beforeEach(async ({ page }) => {
  api = await standard(page)
})

const rows = (page: Page) => page.locator('table.drives tbody tr')
const dialog = (page: Page) => page.getByRole('dialog', { name: /^Share / })
const people = (page: Page) => dialog(page).getByRole('combobox', { name: 'People' })
/** The people a search found, not the options of the Ends menu. */
const found = (page: Page) => page.getByRole('listbox', { name: 'People' }).getByRole('option')
const access = (page: Page) => page.getByRole('region', { name: 'Who has access' })
const section = (page: Page, name: string) => page.getByRole('region', { name, exact: true })

/** Search and add someone in the open Share dialog. */
async function pick(page: Page, query: string) {
  await people(page).fill(query)
  await expect(found(page).first()).toBeVisible()
  await page.keyboard.press('Enter')
}

/** The seeded share (the drive stack-a, with Other Driver) as an every-drive-of-the-car share. */
const carShare = (over: Partial<MockShare> = {}): MockShare =>
  ({ ...api.shares.by_me[0], id: 50, kind: 'car', source_session: null, started_at: null, ...over })

test.describe('the drives list', () => {
  test('says whose drive each is and who sees yours, and filters by whose', async ({ page }) => {
    await page.goto('/')
    await expect(rows(page)).toHaveCount(4)
    await expect(rows(page).nth(1)).toContainText('You')
    await expect(rows(page).nth(1).locator('td').last()).toHaveText('Other Driver')
    await expect(rows(page).nth(3)).toContainText('Other Driver')
    await expect(rows(page).nth(3)).toContainText('Roadster')

    const chips = page.getByRole('group', { name: 'Whose drives' })
    await chips.getByRole('button', { name: 'Mine' }).click()
    await expect(page).toHaveURL(/\?whose=mine$/)
    await expect(rows(page)).toHaveCount(3)
    await expect(page.getByRole('columnheader', { name: 'Driver' })).toHaveCount(0)

    await chips.getByRole('button', { name: 'Shared with me' }).click()
    await expect(page).toHaveURL(/\?whose=shared$/)
    await expect(rows(page)).toHaveCount(1)
    await expect(page.getByRole('columnheader', { name: 'Shared with' })).toHaveCount(0)
    await expect(page.getByText("That's every drive shared with you.")).toBeVisible()
  })

  test('finds a car shared with you by its owner, and keeps whose when the car changes', async ({ page }) => {
    await page.goto('/?whose=shared')
    const car = page.getByRole('combobox', { name: 'Car' })
    await car.click()
    await car.fill('other')
    await expect(page.getByRole('option')).toHaveText(["Other Driver's Roadster"])
    await page.keyboard.press('Enter')
    await expect(page).toHaveURL(/\?whose=shared&car=3$/)
    await expect(rows(page)).toHaveCount(1)
  })

  test('with nothing shared, says how drives get there', async ({ page }) => {
    await page.route('**/api/app/sessions?*', (r) => r.fulfill({ contentType: 'application/json', body: '[]' }))
    await page.goto('/?whose=shared')
    await expect(page.getByText('Nobody has shared a drive with you yet')).toBeVisible()
  })
})

test.describe('a drive', () => {
  test('shared with you says by whom, and offers neither sharing nor deleting', async ({ page }) => {
    await page.goto('/drives/stack-shared')
    await expect(page.getByText('Shared by Other Driver: places they keep private are left out')).toBeVisible()
    await expect(page.getByTestId('details-card')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Share', exact: true })).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Delete drive' })).toHaveCount(0)
  })

  test('of yours is shared with people you search for, and Undo takes it back', async ({ page }) => {
    api.people = [SAM]
    await page.goto('/drives/stack-a')
    await expect(page.getByText('Shared with Other Driver')).toBeVisible()
    await page.getByRole('button', { name: 'Share', exact: true }).click()
    await expect(people(page)).toBeFocused()
    await expect(access(page)).toContainText('Other Driver')

    // one letter isn't searched
    const searches: string[] = []
    page.on('request', (r) => r.url().includes('/people') && searches.push(r.url()))
    await people(page).fill('s')
    await page.waitForTimeout(400)
    expect(searches).toEqual([])
    await pick(page, 'sam')
    await expect(page.getByRole('list', { name: 'Sharing with' })).toContainText('Sam Kay')

    await dialog(page).getByRole('checkbox', { name: /Let them watch/ }).check()
    await dialog(page).getByRole('combobox', { name: 'Ends' }).selectOption('7d')
    await dialog(page).getByRole('button', { name: 'Share', exact: true }).click()
    await expect(page.getByRole('status')).toContainText('Shared with Sam Kay')
    await expect(access(page)).toContainText('Sam Kay')
    const sent = api.writes[0]
    expect([sent.method, sent.path]).toEqual(['POST', '/shares'])
    expect(sent.body).toMatchObject({ source_session: 'stack-a', grantee_ids: [9], include_live: true })
    const days = (Date.parse((sent.body as { ends_at: string }).ends_at) - Date.now()) / 86_400_000
    expect(days).toBeGreaterThan(6.9)
    expect(days).toBeLessThan(7.1)
    // the page behind already says so
    await expect(page.locator('.page-head')).toContainText('and 1 more')

    await page.getByRole('status').getByRole('button', { name: 'Undo' }).click()
    await expect(page.getByRole('status')).toContainText('Undone')
    await expect(access(page)).not.toContainText('Sam Kay')
    await expect(page.locator('.page-head')).toContainText('Shared with Other Driver')
    expect(api.shares.by_me).toHaveLength(1)
  })

  test('can be shared as every drive of its car', async ({ page }) => {
    api.people = [SAM]
    await page.goto('/drives/stack-a')
    await page.getByRole('button', { name: 'Share', exact: true }).click()
    await dialog(page).getByRole('radio', { name: /Every drive of Test car/ }).check()
    // who sees the drive alone isn't who sees the car
    await expect(access(page)).not.toContainText('Other Driver')
    await pick(page, 'sam')
    await dialog(page).getByRole('button', { name: 'Share', exact: true }).click()
    await expect(access(page)).toContainText('Sam Kay')
    expect(api.writes[0].body).toMatchObject({ vehicle_id: 1, grantee_ids: [9], ends_at: null })
    expect(api.writes[0].body).not.toHaveProperty('source_session')
  })

  test("can't be shared twice with the same person, whichever way they see it", async ({ page }) => {
    api.people = [...api.people, SAM]
    api.shares.by_me.push(carShare({ grantee: SAM }))
    await page.goto('/drives/stack-a')
    await page.getByRole('button', { name: 'Share', exact: true }).click()
    await expect(access(page)).toContainText('Sees every drive of Test car')
    await people(page).fill('ot')
    const options = found(page)
    await expect(options.filter({ hasText: 'Other Driver' })).toContainText('Already has access')
    await expect(options.filter({ hasText: 'Sam Kay' })).toContainText('Sees every drive of Test car')
    // neither the keyboard nor a click adds them
    await page.keyboard.press('Enter')
    await options.filter({ hasText: 'Sam Kay' }).click({ force: true })
    await expect(options).toHaveCount(2)
    await expect(page.getByRole('list', { name: 'Sharing with' })).toHaveCount(0)
  })

  test('says so when nobody matches, and what to do', async ({ page }) => {
    api.people = []
    await page.goto('/drives/stack-a')
    await page.getByRole('button', { name: 'Share', exact: true }).click()
    await people(page).fill('nobody')
    await expect(page.getByText('No one called “nobody” has signed in to CANStream')).toBeVisible()
  })

  test('refuses an incomplete share where the mistake is, sending nothing', async ({ page }) => {
    api.people = [SAM]
    await page.goto('/drives/stack-a')
    await page.getByRole('button', { name: 'Share', exact: true }).click()
    const share = dialog(page).getByRole('button', { name: 'Share', exact: true })
    await share.click()
    await expect(dialog(page).getByText('Add someone to share with')).toBeVisible()
    await pick(page, 'sam')
    await dialog(page).getByRole('combobox', { name: 'Ends' }).selectOption('date')
    await share.click()
    await expect(dialog(page).getByText('Pick the day it ends')).toBeVisible()
    await dialog(page).getByLabel('Day').fill('2020-01-01')
    await share.click()
    await expect(dialog(page).getByText('Pick today or a later day')).toBeVisible()
    expect(api.writes).toEqual([])
  })

  test("shows the registry's refusal and keeps what was filled in", async ({ page }) => {
    api.people = [SAM]
    await page.route('**/api/app/shares', (r) => r.request().method() === 'POST'
      ? r.fulfill({ status: 409, contentType: 'application/json', body: '{"detail":"Sam Kay already has access"}' }) : r.fallback())
    await page.goto('/drives/stack-a')
    await page.getByRole('button', { name: 'Share', exact: true }).click()
    await pick(page, 'sam')
    await dialog(page).getByRole('button', { name: 'Share', exact: true }).click()
    await expect(dialog(page).getByRole('alert')).toHaveText('Sam Kay already has access')
    await expect(page.getByRole('list', { name: 'Sharing with' })).toContainText('Sam Kay')
  })

  test('keeps who has access on screen while it refreshes, and when a refresh fails', async ({ page }) => {
    api.people = [SAM]
    await page.goto('/drives/stack-a')
    await page.getByRole('button', { name: 'Share', exact: true }).click()
    await expect(access(page)).toContainText('Other Driver')
    await page.route('**/api/app/shares', (r) => r.request().method() === 'GET'
      ? r.fulfill({ status: 503, contentType: 'application/json', body: '{"detail":"database unavailable"}' }) : r.fallback())
    await pick(page, 'sam')
    await dialog(page).getByRole('button', { name: 'Share', exact: true }).click()
    await expect(access(page).getByRole('alert')).toHaveText("Couldn't refresh the list: database unavailable")
    await expect(access(page)).toContainText('Other Driver')
  })

  test('stops being shared only after confirming; Escape leaves one step at a time', async ({ page }) => {
    await page.goto('/drives/stack-a')
    await page.getByRole('button', { name: 'Share', exact: true }).click()
    await access(page).getByRole('button', { name: 'Remove' }).click()
    const confirm = page.getByRole('alertdialog', { name: 'Stop sharing with Other Driver?' })
    await expect(confirm).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(confirm).toHaveCount(0)
    await expect(dialog(page)).toBeVisible()
    expect(api.writes).toEqual([])

    await access(page).getByRole('button', { name: 'Remove' }).click()
    await confirm.getByRole('button', { name: 'Remove' }).click()
    await expect(access(page)).not.toContainText('Other Driver')
    expect(api.writes.map((w) => `${w.method} ${w.path}`)).toEqual(['DELETE /shares/1'])
    await page.keyboard.press('Escape')
    await expect(dialog(page)).toHaveCount(0)
    await expect(page.locator('.page-head')).not.toContainText('Shared with')
  })
})

test('a car is shared from its editor, and its shares are listed there', async ({ page }) => {
  api.people = [SAM]
  await page.goto('/cars/1')
  const sharing = section(page, 'Sharing')
  await expect(sharing).toContainText('Not shared with anyone.')
  await sharing.getByRole('button', { name: 'Share' }).click()
  await expect(page.getByRole('dialog', { name: 'Share every drive of Test car' })).toBeVisible()
  await pick(page, 'sam')
  await dialog(page).getByRole('button', { name: 'Share', exact: true }).click()
  await expect(access(page)).toContainText('Sam Kay')
  await dialog(page).getByRole('button', { name: 'Close' }).click()
  await expect(sharing.getByRole('listitem')).toHaveText([/Sam Kay.*Ends: Never/])
  await sharing.getByRole('button', { name: 'Remove' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Remove' }).click()
  await expect(sharing).toContainText('Not shared with anyone.')
})

test.describe('the Sharing page', () => {
  test('lists what you share, changes it and stops it', async ({ page }) => {
    api.shares.by_me.push(carShare({ grantee: SAM, active: false, ends_at: '2026-12-10T12:00:00Z' }))
    await page.goto('/sharing')
    const mine = section(page, 'Shared by you')
    const list = mine.locator('tbody tr')
    await expect(list).toHaveText([/Drive of .*2026.* · Test car.*Other Driver.*No.*Never/, /Every drive of Test car.*Sam Kay.*Ended Dec 10, 2026/])

    // an ended share comes back with a new end
    await list.nth(1).getByRole('button', { name: 'Change' }).click()
    const change = page.getByRole('dialog', { name: 'Change sharing with Sam Kay' })
    await expect(change).toContainText('It ended Dec 10, 2026')
    await change.getByRole('combobox', { name: 'Ends' }).selectOption('never')
    await change.getByRole('checkbox').check()
    await change.getByRole('button', { name: 'Save' }).click()
    await expect(change).toHaveCount(0)
    await expect(list.nth(1)).toHaveText(/Yes.*Never/)
    expect(api.writes[0]).toMatchObject({ method: 'PUT', path: '/shares/50', body: { include_live: true, ends_at: null } })

    await list.first().getByRole('button', { name: 'Remove' }).click()
    await page.getByRole('alertdialog').getByRole('button', { name: 'Remove' }).click()
    await expect(list).toHaveCount(1)
    await expect(page.getByRole('status')).toHaveText('Stopped sharing with Other Driver')
  })

  test('keeps an end that is only being looked at', async ({ page }) => {
    api.shares.by_me[0].ends_at = '2099-01-01T00:00:00Z'
    await page.goto('/sharing')
    await section(page, 'Shared by you').getByRole('button', { name: 'Change' }).click()
    const change = page.getByRole('dialog', { name: 'Change sharing with Other Driver' })
    await expect(change.getByRole('combobox', { name: 'Ends' })).toHaveValue('keep')
    await change.getByRole('checkbox').check()
    await change.getByRole('button', { name: 'Save' }).click()
    await expect(change).toHaveCount(0)
    expect(api.writes[0].body).toEqual({ include_live: true, ends_at: '2099-01-01T00:00:00Z' })
  })

  test('hides a share from your lists and brings it back', async ({ page }) => {
    await page.goto('/sharing')
    const theirs = section(page, 'Shared with you')
    await expect(theirs.locator('tbody tr')).toHaveText([/Other Driver.*Drive of .* · Roadster.*Allowed/])
    await theirs.getByRole('button', { name: 'Hide from my list' }).click()
    await expect(theirs).toContainText('Everything shared with you is hidden')
    await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Drives' }).click()
    await expect(rows(page)).toHaveCount(3)

    await page.goBack()
    await theirs.getByRole('checkbox', { name: 'Show 1 hidden' }).check()
    // still there to open, and to put back
    await expect(theirs.getByRole('link', { name: /Roadster/ })).toHaveAttribute('href', '/drives/stack-shared')
    await theirs.getByRole('button', { name: 'Show again' }).click()
    await expect(theirs.getByRole('button', { name: 'Hide from my list' })).toBeVisible()
    expect(api.shares.with_me[0].hidden).toBe(false)
  })

  test("a hidden car's drives are in no list, so it has no link until it's shown again", async ({ page }) => {
    const car = { ...api.shares.with_me[0], kind: 'car' as const, source_session: null, started_at: null }
    api.shares.with_me = [car]
    await page.goto('/sharing')
    const theirs = section(page, 'Shared with you')
    await expect(theirs.getByRole('link', { name: 'Every drive of Roadster' })).toHaveAttribute('href', '/?whose=shared&car=3')
    await theirs.getByRole('button', { name: 'Hide from my list' }).click()
    await theirs.getByRole('checkbox', { name: 'Show 1 hidden' }).check()
    await expect(theirs).toContainText('Every drive of Roadster')
    await expect(theirs.getByRole('link')).toHaveCount(0)
  })

  test('with nothing shared either way, says how to start', async ({ page }) => {
    api.shares = { by_me: [], with_me: [] }
    await page.goto('/sharing')
    await expect(section(page, 'Shared by you')).toContainText("You haven't shared anything")
    await expect(section(page, 'Shared with you')).toContainText('Nobody has shared a drive with you yet')
  })

  test('lists that fail to load say why and try again', async ({ page }) => {
    let fail = true
    await page.route('**/api/app/shares', (r) =>
      fail ? r.fulfill({ status: 503, contentType: 'application/json', body: '{"detail":"database unavailable"}' }) : r.fallback())
    await page.goto('/sharing')
    const mine = section(page, 'Shared by you')
    await expect(mine.getByRole('alert')).toContainText('database unavailable')
    fail = false
    await mine.getByRole('button', { name: 'Try again' }).click()
    await expect(mine.locator('tbody tr')).toHaveCount(1)
  })
})

test('a drive still recording, shared without live view, says when it opens and links nowhere', async ({ page }) => {
  Object.assign(api.shares.with_me[0], { waiting: true, include_live: false })
  Object.assign(api.shares.by_me[0], { waiting: true })
  await page.goto('/sharing')
  const theirs = section(page, 'Shared with you')
  await expect(theirs).toContainText('Still recording: opens once the drive is over')
  await expect(theirs.getByRole('link')).toHaveCount(0)
  await expect(section(page, 'Shared by you')).toContainText('opens for them once the drive is over')
})

test.describe('privacy zones', () => {
  const zones = (page: Page) => section(page, 'Privacy zones')
  const map = (page: Page) => page.getByRole('application', { name: 'Privacy zones map' })
  const near = (a: number, b: number) => expect(Math.abs(a - b)).toBeLessThan(0.02)

  test('are drawn on the map and added where you click', async ({ page }) => {
    await page.goto('/sharing')
    await expect(zones(page).getByRole('listitem')).toHaveText([/Home\s*656 ft around the pin/])
    await expect(map(page).locator('path.leaflet-interactive')).toHaveCount(1)

    await zones(page).getByRole('button', { name: 'Add a zone' }).click()
    await expect(map(page).locator('.zone-pin')).toBeVisible()
    await zones(page).getByRole('textbox', { name: 'Name' }).fill('Work')
    await zones(page).getByRole('slider').fill('500')
    await expect(zones(page).getByText('Reach: 0.31 mi from the pin')).toBeVisible()
    const box = (await map(page).boundingBox())!
    await map(page).click({ position: { x: box.width * 0.8, y: box.height * 0.3 } })
    await zones(page).getByRole('button', { name: 'Save zone' }).click()
    await expect(page.getByRole('status')).toContainText('Zone saved')
    await expect(zones(page).getByRole('listitem')).toHaveText([/Home/, /Work\s*0\.31 mi/])

    const sent = api.writes[0].body as { name: string; lat: number; lon: number; radius_m: number }
    expect(sent).toMatchObject({ name: 'Work', radius_m: 500 })
    // up and right of the zone at (10, 20) the map opened on
    expect(sent.lat).toBeGreaterThan(10)
    expect(sent.lon).toBeGreaterThan(20)
    near(sent.lat, 10)
    near(sent.lon, 20)
  })

  test('are moved by dragging the pin, and picked by clicking them', async ({ page }) => {
    await page.goto('/sharing')
    await expect(zones(page).getByRole('listitem')).toHaveCount(1)
    const box = (await map(page).boundingBox())!
    await map(page).click({ position: { x: box.width / 2, y: box.height / 2 } })
    await expect(zones(page).getByRole('textbox', { name: 'Name' })).toHaveValue('Home')
    const pin = (await map(page).locator('.zone-pin').boundingBox())!
    await page.mouse.move(pin.x + pin.width / 2, pin.y + pin.height / 2)
    await page.mouse.down()
    await page.mouse.move(pin.x - 80, pin.y + 10, { steps: 5 })
    await page.mouse.up()
    await zones(page).getByRole('button', { name: 'Save zone' }).click()
    await expect(zones(page).getByRole('listitem')).toHaveCount(1)
    const sent = api.writes[0]
    expect([sent.method, sent.path]).toEqual(['PUT', '/zones/1'])
    const to = sent.body as { lat: number; lon: number; radius_m: number }
    expect(to.lon).toBeLessThan(20)
    near(to.lon, 20)
    expect(to.radius_m).toBe(200)
  })

  test('need a name, and show a refusal where it belongs', async ({ page }) => {
    await page.route('**/api/app/zones', (r) => r.request().method() === 'POST'
      ? r.fulfill({
        status: 422, contentType: 'application/json',
        body: JSON.stringify({ detail: [{ loc: ['body', 'lat'], msg: 'Input should be less than or equal to 90', type: 'less_than_equal' }] }),
      }) : r.fallback())
    await page.goto('/sharing')
    await zones(page).getByRole('button', { name: 'Add a zone' }).click()
    await zones(page).getByRole('button', { name: 'Save zone' }).click()
    await expect(zones(page).getByText('Give the zone a name')).toBeVisible()
    await zones(page).getByRole('textbox', { name: 'Name' }).fill('Work')
    await zones(page).getByRole('button', { name: 'Save zone' }).click()
    await expect(zones(page).getByText('Put the pin on the map')).toBeVisible()
    await expect(zones(page).getByRole('textbox', { name: 'Name' })).toHaveValue('Work')
  })

  test('are deleted only after saying what that shows again', async ({ page }) => {
    await page.goto('/sharing')
    await zones(page).getByRole('button', { name: 'Delete' }).click()
    const confirm = page.getByRole('alertdialog', { name: 'Delete the zone Home?' })
    await expect(confirm).toContainText('Everyone you share with sees your route there again')
    await confirm.getByRole('button', { name: 'Delete zone' }).click()
    await expect(zones(page)).toContainText('No privacy zones')
    await expect(map(page).locator('path.leaflet-interactive')).toHaveCount(0)
  })

  test("the first one starts at your latest drive's start, called Home", async ({ page }) => {
    api.zones = []
    await page.route('**/api/app/sessions/stack-rec/track', async (r) =>
      r.fulfill({ contentType: 'application/json', body: JSON.stringify({ columns: ['s', 'lat', 'lon', 'kph'], rows: [[0, 12, 24, 30], [1, 12.001, 24.001, 30]] }) }))
    // the map opens on the world and goes there, zoomed in, once the drive is known
    const zoomedIn = page.waitForRequest(/tile\.openstreetmap\.org\/15\//)
    await page.goto('/sharing#zones')
    await expect(zones(page)).toContainText('No privacy zones')
    await zoomedIn
    await zones(page).getByRole('button', { name: 'Add a zone' }).click()
    await zones(page).getByRole('button', { name: 'Save zone' }).click()
    await expect(zones(page).getByRole('listitem')).toHaveText([/Home/])
    const sent = api.writes[0].body as { name: string; lat: number; lon: number }
    expect(sent.name).toBe('Home')
    near(sent.lat, 12)
    near(sent.lon, 24)
  })

  /** No zones yet, and the latest drive's route arrives only when the returned function is called. */
  async function slowStart(page: Page) {
    api.zones = []
    let send = () => {}
    const sent = new Promise<void>((resolve) => { send = resolve })
    await page.route('**/api/app/sessions/stack-rec/track', async (r) => {
      await sent
      await r.fulfill({ contentType: 'application/json', body: JSON.stringify({ columns: ['s', 'lat', 'lon', 'kph'], rows: [[0, 12, 24, 30], [1, 12.001, 24.001, 30]] }) })
    })
    return send
  }

  /** A click (in the map's middle by default) that zooms in to `zoom`, and the end of that zoom. */
  async function clickCloser(page: Page, zoom: number, position?: { x: number; y: number }) {
    const tiles = page.waitForRequest(new RegExp(`tile\\.openstreetmap\\.org/${zoom}/`))
    await map(page).click({ position })
    await tiles
    await expect(map(page).locator('.leaflet-zoom-anim')).toHaveCount(0)
  }

  test('a new zone has no place until its pin is on the map, and takes the drive\'s start when that arrives', async ({ page }) => {
    const arrive = await slowStart(page)
    await page.goto('/sharing')
    await zones(page).getByRole('button', { name: 'Add a zone' }).click()
    await expect(zones(page).getByText('Click the map where the zone goes')).toBeVisible()
    await zones(page).getByRole('button', { name: 'Save zone' }).click()
    await expect(zones(page).getByText('Click the map to put the pin where the zone goes')).toBeVisible()
    await expect(map(page).locator('.zone-pin')).toHaveCount(0)
    expect(api.writes).toEqual([])

    arrive()
    await expect(map(page).locator('.zone-pin')).toBeVisible()
    await zones(page).getByRole('button', { name: 'Save zone' }).click()
    await expect(zones(page).getByRole('listitem')).toHaveText([/Home/])
    const sent = api.writes[0].body as { lat: number; lon: number }
    near(sent.lat, 12)
    near(sent.lon, 24)
  })

  test('from far out a click zooms in before it places the pin, and a pin placed by hand stays', async ({ page }) => {
    const arrive = await slowStart(page)
    await page.goto('/sharing')
    await zones(page).getByRole('button', { name: 'Add a zone' }).click()
    // the world map opens on (20, 0): two clicks on its middle zoom in there, the third places the pin
    for (const zoom of [7, 12]) {
      await clickCloser(page, zoom)
      await expect(map(page).locator('.zone-pin')).toHaveCount(0)
    }
    await map(page).click()
    await expect(map(page).locator('.zone-pin')).toBeVisible()
    const drawn = page.waitForResponse('**/api/app/sessions/stack-rec/track')
    arrive()
    await drawn
    await zones(page).getByRole('button', { name: 'Save zone' }).click()
    await expect(zones(page).getByRole('listitem')).toHaveText([/Home/])
    const sent = api.writes[0].body as { lat: number; lon: number }
    // not where the drive began (12, 24); half a degree is a pixel or two of the world map's first click
    expect(Math.abs(sent.lat - 20)).toBeLessThan(0.5)
    expect(Math.abs(sent.lon)).toBeLessThan(0.5)
  })

  test('a click inside a saved zone places the new one there instead of opening the saved one', async ({ page }) => {
    await page.goto('/sharing')
    await expect(zones(page).getByRole('listitem')).toHaveCount(1)
    await zones(page).getByRole('button', { name: 'Add a zone' }).click()
    await zones(page).getByRole('textbox', { name: 'Name' }).fill('Garage')
    const box = (await map(page).boundingBox())!
    await map(page).click({ position: { x: box.width / 2 + 40, y: box.height / 2 } })
    await expect(zones(page).getByRole('heading', { name: 'New zone' })).toBeVisible()
    await expect(zones(page).getByRole('textbox', { name: 'Name' })).toHaveValue('Garage')
    await zones(page).getByRole('button', { name: 'Save zone' }).click()
    await expect(zones(page).getByRole('listitem')).toHaveCount(2)
    expect([api.writes[0].method, api.writes[0].path]).toEqual(['POST', '/zones'])
    const sent = api.writes[0].body as { lon: number }
    expect(sent.lon).toBeGreaterThan(20)
    near(sent.lon, 20)
  })

  test('a place past the date line is sent as the map names it', async ({ page }) => {
    await slowStart(page)  // the start never arrives: the world map stays
    await page.goto('/sharing')
    await zones(page).getByRole('button', { name: 'Add a zone' }).click()
    const box = (await map(page).boundingBox())!
    const [x, y] = [box.x + box.width / 2, box.y + box.height / 2]
    // west by about 170 degrees, then a click towards the right edge: past 180 from there
    await page.mouse.move(x + 240, y)
    await page.mouse.down()
    await page.mouse.move(x - 240, y, { steps: 12 })
    await page.mouse.up()
    await clickCloser(page, 7, { x: box.width * 0.75, y: box.height / 2 })
    await clickCloser(page, 12)
    await map(page).click()
    await expect(map(page).locator('.zone-pin')).toBeVisible()
    await zones(page).getByRole('button', { name: 'Save zone' }).click()
    await expect(zones(page).getByRole('listitem')).toHaveCount(1)
    const { lon } = api.writes[0].body as { lon: number }
    expect(lon).toBeGreaterThan(-180)
    expect(lon).toBeLessThan(0)
  })
})
