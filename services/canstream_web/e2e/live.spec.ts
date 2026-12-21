import { type Locator, type Page, expect, test as base } from '@playwright/test'

import { LiveServer } from './live-server'
import { type ApiState, type MockShare, fixture, standard } from './support'

/** drive-summary's answer for the seeded drive: any summary will do. */
const SUMMARY = fixture('summary-stack-a')

const test = base.extend<{ api: ApiState; live: LiveServer }>({
  api: [async ({ page }, use) => { await use(await standard(page)) }, { auto: true }],
  live: [async ({ page, api: _api }, use) => {
    const live = new LiveServer()
    await live.attach(page)
    await use(live)
    await live.close()
  }, { auto: true }],
})

const PAGE = '/drives/stack-rec'
const speed = (page: Page) => page.getByTestId('now-card').locator('.v')
const car = (page: Page) => page.locator('.car-mark')
const link = (page: Page) => page.getByTestId('link-card')
/** Open the live page and wait until its connection is there to send on. */
async function watch(page: Page, live: LiveServer) {
  await page.goto(PAGE)
  await expect.poll(() => live.watched).toBe(1)
}
/** How far a mark is from the middle of the map, in pixels. */
async function offCentre(page: Page, mark: Locator): Promise<number> {
  const [m, c] = await Promise.all([page.getByTestId('route-map').boundingBox(), mark.boundingBox()])
  return Math.hypot(m!.x + m!.width / 2 - c!.x - c!.width / 2, m!.y + m!.height / 2 - c!.y - c!.height / 2)
}

test.describe('the drives page', () => {
  const strip = (page: Page) => page.getByRole('region', { name: 'Live now' })
  const dot = (page: Page) => page.getByRole('img', { name: 'live now' })

  test('shows a drive that is live above the list, with a dot in the navigation on every page', async ({ page, api }) => {
    api.drives['stack-rec'] = { last_heard_at: new Date().toISOString(), watching: ['Other Driver'] }
    await page.goto('/')
    await expect(strip(page).getByRole('listitem')).toHaveCount(1)
    await expect(strip(page)).toContainText('Your Test car')
    await expect(strip(page)).toContainText('1 watching')
    await expect(strip(page)).not.toContainText('no data')
    await page.goto('/cars')
    await expect(dot(page)).toBeVisible()
    await page.getByRole('link', { name: /Drives/ }).click()
    await strip(page).getByRole('link').click()
    await expect(page).toHaveURL(new RegExp(`${PAGE}$`))
    await expect(speed(page)).toBeVisible()
  })

  test('says when the phone has not been heard for a while', async ({ page, api }) => {
    api.drives['stack-rec'] = { last_heard_at: new Date(Date.now() - 190_000).toISOString() }
    await page.goto('/')
    await expect(strip(page)).toContainText(/no data for 3m1\ds/)
  })

  test('names whose drive it is when it is shared', async ({ page, api }) => {
    api.drives['stack-rec'] = { owner: { id: 2, name: 'Other Driver', email: null } }
    await page.goto('/')
    await expect(strip(page)).toContainText("Other Driver's Test car")
  })

  test('shows nothing about live when no drive is recording', async ({ page, api }) => {
    api.drives['stack-rec'] = { state: 'complete' }
    await page.goto('/')
    await expect(page.locator('table.drives tbody tr')).toHaveCount(4)
    await expect(strip(page)).toHaveCount(0)
    await expect(dot(page)).toHaveCount(0)
  })

  test('updates by itself when a drive ends or starts, the rest of the list staying', async ({ page, api }) => {
    await page.clock.install()
    await page.goto('/')
    const first = page.locator('table.drives tbody tr').first()
    await expect(first).toContainText('Recording')
    await expect(strip(page)).toBeVisible()
    api.drives['stack-rec'] = { state: 'complete' }
    await page.clock.runFor(21_000)
    await expect(strip(page)).toHaveCount(0)
    await expect(first).toContainText('Complete')
    await expect(page.locator('table.drives tbody tr')).toHaveCount(4)
    api.drives['stack-rec'] = {}
    await page.clock.runFor(21_000)
    await expect(strip(page)).toBeVisible()
    await expect(first).toContainText('Recording')
  })

  test('a live drive that is no longer shared leaves the list too, and older drives still follow', async ({ page, api }) => {
    api.drives['stack-rec'] = { owner: { id: 2, name: 'Other Driver', email: null } }
    const [live, over] = fixture<Record<string, unknown>[]>('sessions')
    const all = [
      { ...live, owner: { id: 2, name: 'Other Driver', email: null } },
      ...Array.from({ length: 40 }, (_, i) => ({ ...over, source_session: `d${i + 1}` })),
    ]
    let shared = true
    await page.route('**/api/app/sessions?*', (r) => {
      const q = new URL(r.request().url()).searchParams
      const rows = shared ? all : all.slice(1)
      if (q.get('recording') === 'true') return r.fulfill({ json: shared ? [all[0]] : [] })
      const from = Number(q.get('offset'))
      return r.fulfill({ json: rows.slice(from, from + Number(q.get('limit'))) })
    })
    await page.clock.install()
    await page.goto('/')
    const rows = page.locator('table.drives tbody tr')
    await expect(rows).toHaveCount(30)
    await expect(rows.first()).toContainText('Recording')
    shared = false
    await page.clock.runFor(21_000)
    await expect(strip(page)).toHaveCount(0)
    await expect(rows.first()).not.toContainText('Recording')
    await expect(rows).toHaveCount(30)
    await page.getByRole('button', { name: /more|older/i }).click()
    await expect(rows).toHaveCount(40)  // every older one, none of them skipped or twice
    const links = await rows.locator('a').evaluateAll((as) => as.map((a) => a.getAttribute('href')))
    expect(new Set(links).size).toBe(40)
  })

  test('keeps working when asking what is live fails', async ({ page }) => {
    await page.route('**/api/app/sessions?*recording=true*', (r) => r.fulfill({ status: 500, body: 'boom' }))
    await page.goto('/')
    await expect(page.locator('table.drives tbody tr')).toHaveCount(4)
    await expect(strip(page)).toHaveCount(0)
  })
})

test.describe('watching a drive', () => {
  test('shows the drive so far, then each second as it comes', async ({ page, live }) => {
    await watch(page, live)
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Live Your Test car, on the road now')
    await expect(page).toHaveTitle('Live: Your Test car · CANStream')
    await expect(car(page)).toBeVisible()
    await expect(page.getByTestId('last-minutes').locator('[data-strip]')).toHaveCount(2)
    live.update({ rows: [live.row(1, { speed_kph: 80.4672, rpm: 2345, throttle_pct: 31, brake_on: false, brake_kpa: 0, prndl: 'D', gear: 4, coolant_c: 90 })] })
    await expect(speed(page)).toHaveText('50')
    const now = page.getByTestId('now-card')
    for (const text of ['D4', '2,345', '31%', 'off', '194 °F']) await expect(now).toContainText(text)
    await expect(page.locator('.updated')).toContainText(/Updated \ds ago/)
    await expect(link(page)).toContainText('Phone to serverSending')
    await expect(page.getByRole('button', { name: 'Delete drive' })).toBeDisabled()
  })

  test('shows only the readings the car gives', async ({ page, live }) => {
    const keep = new Set(['s', 'lat', 'lon', 'speed_kph'])
    live.start.rows = live.start.rows.map((r) => r.map((v, i) => (keep.has(live.start.columns[i]) ? v : null)))
    await watch(page, live)
    await expect(speed(page)).toHaveText(/^\d+$/)
    await expect(page.locator('.meter')).toHaveCount(0)
    await expect(page.locator('.gear')).toHaveCount(0)
    await expect(page.locator('[data-strip]')).toHaveCount(1)
    await expect(page.getByTestId('gmeter-card')).toHaveCount(0)
    await expect(page.getByTestId('road-here-card')).toHaveCount(0)
    await expect(link(page)).toContainText('Nothing from the dongle')
  })

  test('follows the car until the map is dragged, and again when asked', async ({ page, live }) => {
    await watch(page, live)
    const follow = page.getByRole('button', { name: /the car$/ })
    await expect(follow).toHaveText('Following the car')
    await expect(car(page)).toBeVisible()
    const i = live.start.columns.indexOf('lat')
    const lat = live.start.rows[live.start.rows.length - 1][i] as number
    live.update({ rows: [live.row(1, { lat: lat + 0.002 })] })
    await expect.poll(() => offCentre(page, car(page))).toBeLessThan(3)
    const box = (await page.getByTestId('route-map').boundingBox())!
    await page.mouse.move(box.x + 300, box.y + 100)
    await page.mouse.down()
    await page.mouse.move(box.x + 450, box.y + 150, { steps: 5 })
    await page.mouse.up()
    await expect(follow).toHaveText('Follow the car')
    await expect(follow).toHaveAttribute('aria-pressed', 'false')
    live.update({ rows: [live.row(2, { lat: lat + 0.0021 })] })
    await page.waitForTimeout(500)
    expect(await offCentre(page, car(page))).toBeGreaterThan(50)
    await follow.click()
    await expect.poll(() => offCentre(page, car(page))).toBeLessThan(3)
  })

  test('zooming keeps the car in the middle and the zoom', async ({ page }) => {
    await page.goto(PAGE)
    await expect(car(page)).toBeVisible()
    await page.getByRole('button', { name: 'Zoom out' }).click()
    await expect.poll(() => offCentre(page, car(page))).toBeLessThan(3)
    await expect(page.getByRole('button', { name: 'Following the car' })).toBeVisible()
  })

  test('says who is watching, and shares with live view on from here', async ({ page, live, api }) => {
    await watch(page, live)
    live.update({ watching: ['Other Driver', 'Sam K.'] })
    await expect(page.locator('.page-head')).toContainText('Other Driver and Sam K. are watching')
    await page.getByRole('button', { name: 'Share live view' }).click()
    const dialog = page.getByRole('dialog')
    await expect(dialog.getByRole('checkbox', { name: /Let them watch while you drive/ })).toBeChecked()
    await page.getByRole('combobox', { name: 'People' }).fill('oth')
    await page.getByRole('listbox', { name: 'People' }).getByRole('option').click()
    await dialog.getByRole('button', { name: 'Share', exact: true }).click()
    await expect.poll(() => api.writes.length).toBe(1)
    expect(api.writes[0].body).toMatchObject({ source_session: 'stack-rec', include_live: true })
  })

  const access = (over: Partial<MockShare>): MockShare => ({ ...fixture<{ by_me: MockShare[] }>('shares').by_me[0], id: 50, ...over })

  test('gives live view to someone who has the drive without it', async ({ page, live, api }) => {
    api.shares.by_me = [access({ source_session: 'stack-rec', ends_at: '2099-01-01T00:00:00Z', waiting: true })]
    await watch(page, live)
    await page.getByRole('button', { name: 'Share live view' }).click()
    const dialog = page.getByRole('dialog')
    await page.getByRole('combobox', { name: 'People' }).fill('oth')
    await expect(page.getByRole('listbox', { name: 'People' })).toContainText('Has access without live view: turn it on below')
    await dialog.getByRole('button', { name: 'Turn on live view' }).click()
    await expect(page.getByText('Other Driver can watch live now')).toBeVisible()
    await expect(dialog.getByRole('button', { name: 'Turn on live view' })).toHaveCount(0)
    await expect(dialog.locator('.access .pill')).toHaveText('Live')
    // only live view changes: it still ends when it did
    expect(api.writes).toEqual([{ method: 'PUT', path: '/shares/50', body: { include_live: true, ends_at: '2099-01-01T00:00:00Z' } }])
  })

  test('says so when live view can\'t be turned on', async ({ page, live, api }) => {
    api.shares.by_me = [access({ source_session: 'stack-rec' })]
    await page.route('**/api/app/shares/50', (r) => r.fulfill({ status: 503, json: { detail: 'try later' } }))
    await watch(page, live)
    await page.getByRole('button', { name: 'Share live view' }).click()
    const button = page.getByRole('dialog').getByRole('button', { name: 'Turn on live view' })
    await button.click()
    await expect(page.getByRole('alert')).toContainText("Couldn't turn on live view for Other Driver")
    await expect(button).toBeEnabled()
  })

  test('shares a drive live with someone who sees the car only once a drive is over', async ({ page, live, api }) => {
    api.shares.by_me = [access({ kind: 'car', source_session: null })]
    await watch(page, live)
    await page.getByRole('button', { name: 'Share live view' }).click()
    const dialog = page.getByRole('dialog')
    await expect(dialog).toContainText('Sees every drive of Test car once it is over')
    await page.getByRole('combobox', { name: 'People' }).fill('oth')
    await page.getByRole('listbox', { name: 'People' }).getByRole('option').click()
    await dialog.getByRole('button', { name: 'Share', exact: true }).click()
    await expect.poll(() => api.writes.length).toBe(1)
    expect(api.writes[0].body).toMatchObject({ source_session: 'stack-rec', include_live: true })
  })

  test('the strips fit the page when their first values come late', async ({ page, live }) => {
    const at = ['speed_kph', 'throttle_pct'].map((c) => live.start.columns.indexOf(c))
    live.start.rows = live.start.rows.map((r) => r.map((v, i) => (at.includes(i) ? null : v)))
    await page.setViewportSize({ width: 390, height: 844 })
    await watch(page, live)
    await expect(car(page)).toBeVisible()
    await expect(page.getByTestId('last-minutes')).toHaveCount(0)
    live.update({ rows: [live.row(1, { speed_kph: 50 }), live.row(2, { speed_kph: 51 })] })
    const plot = page.locator('[data-strip="speed"] svg')
    await expect(plot).toBeVisible()
    // drawn at the size it has on screen, not shrunk to it
    await expect.poll(async () => Number(await plot.getAttribute('width'))).toBeLessThan(390)
  })

  test('reads both strips at the pointer', async ({ page }) => {
    await page.goto(PAGE)
    const strips = page.getByTestId('last-minutes')
    await expect(strips.locator('.strip-head .num')).toHaveCount(0)
    const box = (await strips.locator('[data-strip="speed"] svg').boundingBox())!
    await page.mouse.move(box.x + box.width - 12, box.y + 40)
    await expect(strips.locator('[data-strip="speed"] .num')).toHaveText(/^\d+\.\d mph \d+ s earlier$/)
    await expect(strips.locator('[data-strip="throttle"] .num')).toHaveText(/^\d+% \d+ s earlier$/)
  })

  test('counts the drive\'s road hits', async ({ page, live }) => {
    await watch(page, live)
    await expect(page.getByTestId('road-here-card')).toContainText('0 hits so far')
    const [s, lat, lon] = ['s', 'lat', 'lon'].map((c) => live.start.rows[2][live.start.columns.indexOf(c)])
    live.update({ hits: [{ s, lat, lon, peak_g: 0.6, kph: 50 }] })
    await expect(page.getByTestId('road-here-card')).toContainText('1 hit so far')
  })
})

test.describe('when the data stops', () => {
  test('a quiet phone is said after 20 seconds, and the gap fills in', async ({ page, live }) => {
    await watch(page, live)
    const banner = page.getByText(/No new data for/)
    live.update({ quiet_s: 15, behind_s: 19 })
    await expect(page.locator('.updated')).toContainText('Updated 15s ago')
    await expect(banner).toHaveCount(0)
    // the page counts on between messages
    await expect(banner).toContainText(/No new data for 2\ds\./, { timeout: 8_000 })
    await expect(link(page)).toContainText('Phone to serverNothing for 2')
    await expect(page.getByText('As last seen, not as it is now')).toBeVisible()
    live.update({ rows: [live.row(1), live.row(2), live.row(3)] })
    await expect(banner).toHaveCount(0)
    await expect(link(page)).toContainText('Phone to serverSending')
  })

  test('a lost connection keeps the last picture and connects again by itself', async ({ page, live }) => {
    await watch(page, live)
    await expect(car(page)).toBeVisible()
    live.refuse = 503
    live.cut()
    await expect(page.getByText('Connection lost, trying again.')).toBeVisible()
    await expect(car(page)).toBeVisible()
    await expect(speed(page)).toHaveText(/^\d+$/)
    live.refuse = null
    await expect(page.getByText('Connection lost, trying again.')).toHaveCount(0)
    await expect(page.locator('.updated')).toBeVisible()
  })

  test('a live view that can\'t be reached says so and keeps trying', async ({ page, live }) => {
    live.refuse = 503
    await page.goto(PAGE)
    await expect(page.getByText("Can't reach the live view, trying again.")).toBeVisible()
    live.refuse = null
    await expect(car(page)).toBeVisible()
  })

  test('a stream that asks to renew connects again without a word', async ({ page, live }) => {
    await watch(page, live)
    await expect(car(page)).toBeVisible()
    const said: string[] = []
    page.on('console', (m) => m.type() === 'error' && said.push(m.text()))
    live.end('renew')
    await expect(page.getByText(/Connection lost/)).toHaveCount(0)
    await expect.poll(() => live.connections).toBe(2)
    await expect(car(page)).toBeVisible()
    expect(said).toEqual([])
  })

  test('leaving the page closes the connection', async ({ page, live }) => {
    await watch(page, live)
    await expect(car(page)).toBeVisible()
    await page.getByRole('link', { name: 'Cars' }).click()
    await expect(page.getByRole('heading', { name: 'Cars' })).toBeVisible()
    await expect.poll(() => live.watched).toBe(0)
    await page.waitForTimeout(1_500)
    expect(live.connections).toBe(1)
  })
})

test.describe('what the viewer can\'t see', () => {
  const blank = (live: LiveServer, from: number) => {
    const [lat, lon] = [live.start.columns.indexOf('lat'), live.start.columns.indexOf('lon')]
    live.start.rows = live.start.rows.map((r, n) => (n < from ? r : r.map((v, i) => (i === lat || i === lon ? null : v))))
  }

  test('a car in a place its owner keeps private is off the map, and the trail stays', async ({ page, live, api }) => {
    api.drives['stack-rec'] = { owner: { id: 2, name: 'Other Driver', email: null } }
    await watch(page, live)
    await expect(car(page)).toBeVisible()
    live.update({ withheld: true })
    await expect(car(page)).toHaveCount(0)
    await expect(page.getByText("The car is out of sight: it's somewhere Other Driver keeps private, or has no GPS fix.")).toBeVisible()
    await expect(page.getByTestId('route-map')).toBeVisible()
    // what it did when it was last seen isn't what it does now
    const note = page.getByText('As last seen, not as it is now')
    await expect(note).toBeVisible()
    await expect(page.getByRole('heading', { name: 'Last 2 minutes seen' })).toBeVisible()
    live.update({ rows: [live.row(1)] })
    await expect(car(page)).toBeVisible()
    await expect(note).toHaveCount(0)
    await expect(page.getByRole('heading', { name: 'Last 2 minutes', exact: true })).toBeVisible()
  })

  test('a drive that hasn\'t left a private place shows nothing yet', async ({ page, live }) => {
    Object.assign(live.start, { rows: [], withheld: true, behind_s: null, quiet_s: null })
    await watch(page, live)
    await expect(page.getByText('Nothing to show yet')).toBeVisible()
    await expect(page.getByTestId('now-card')).toHaveCount(0)
    await expect(link(page)).toContainText('Phone to serverNothing yet')
  })

  test('a drive whose first data is on the way says so', async ({ page, live }) => {
    const rows = live.start.rows
    Object.assign(live.start, { rows: [], behind_s: null, quiet_s: null })
    await watch(page, live)
    await expect(page.getByText('Waiting for the first data')).toBeVisible()
    live.update({ rows })
    await expect(car(page)).toBeVisible()
    await expect(page.getByText('Waiting for the first data')).toHaveCount(0)
  })

  test('without a GPS fix the readings are there and the map says why it isn\'t', async ({ page, live }) => {
    blank(live, 0)
    await page.goto(PAGE)
    await expect(page.getByText('No GPS fix yet')).toBeVisible()
    await expect(speed(page)).toHaveText(/^\d+$/)
  })

  test('a fix lost on the way leaves the car where it last had one, and says so', async ({ page, live }) => {
    blank(live, live.start.rows.length - 10)
    await watch(page, live)
    await expect(car(page)).toBeVisible()
    await expect(page.getByText('No GPS fix right now: the car is where it last had one.')).toBeVisible()
  })
})

test.describe('the end', () => {
  test('of the drive turns the page into the drive\'s own, and the summary comes by itself', async ({ page, live, api }) => {
    await watch(page, live)
    await expect(car(page)).toBeVisible()
    api.drives['stack-rec'] = { state: 'complete', ended_at: new Date().toISOString() }
    live.end('over')
    await expect(page.getByText(/The drive ended at/)).toBeVisible()
    await expect(page.getByText('Summary not ready yet')).toBeVisible()
    await expect(page.getByRole('heading', { level: 1 })).not.toContainText('Live')
    await page.route('**/api/app/sessions/stack-rec/summary', (r) => r.fulfill({ contentType: 'application/json', body: JSON.stringify(SUMMARY) }))
    await expect(page.getByTestId('summary-card')).toContainText('mi', { timeout: 13_000 })
    await expect(page.getByText(/The drive ended at/)).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Delete drive' })).toBeEnabled()
  })

  test('of a drive the server hears of late still brings the summary, past a failed try', async ({ page, live, api }) => {
    await page.clock.install()
    await watch(page, live)
    await expect(car(page)).toBeVisible()
    // the phone had no signal: the drive ended 20 minutes ago, and the server has only just been told
    const ended = await page.evaluate(() => new Date(Date.now() - 20 * 60_000).toISOString())
    api.drives['stack-rec'] = { state: 'complete', ended_at: ended, last_heard_at: ended }
    live.end('over')
    await expect(page.getByText(/The drive ended at/)).toBeVisible()
    let tries = 0
    await page.route('**/api/app/sessions/stack-rec/summary', (r) => {
      tries++
      return tries === 1 ? r.fulfill({ status: 502, body: 'restarting' }) : r.fulfill({ json: SUMMARY })
    })
    await page.clock.runFor(10_500)
    await expect.poll(() => tries).toBe(1)
    await expect(page.getByText(/The drive ended at/)).toBeVisible()
    await page.clock.runFor(10_500)
    await expect(page.getByTestId('summary-card')).toContainText('mi')
  })

  test('of the sharing takes the drive off the page', async ({ page, live, api }) => {
    api.drives['stack-rec'] = { owner: { id: 2, name: 'Other Driver', email: null } }
    await watch(page, live)
    await expect(car(page)).toBeVisible()
    live.refuse = 404
    await page.route('**/api/app/sessions?*recording=true*', (r) => r.fulfill({ json: [] }))
    live.end('gone')
    await expect(page.getByText("This drive isn't shared with you any more")).toBeVisible()
    await expect(page.getByRole('img', { name: 'live now' })).toHaveCount(0)
    await expect(page).toHaveTitle('CANStream')
    await expect(page.getByTestId('route-map')).toHaveCount(0)
    await expect(page.getByTestId('now-card')).toHaveCount(0)
    await page.getByRole('link', { name: 'Go to your drives' }).click()
    await expect(page).toHaveURL('http://localhost:4173/')
  })
})

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 } })

  test('nothing is pushed off the side, and the readings come after the map', async ({ page }) => {
    await page.goto('/')
    const sideways = () => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
    await expect(page.getByRole('region', { name: 'Live now' })).toBeVisible()
    expect(await sideways()).toBe(0)
    await page.goto(PAGE)
    await expect(speed(page)).toBeVisible()
    expect(await sideways()).toBe(0)
    const plots = await page.locator('.strips svg').evaluateAll((all) => all.map((x) => x.getBoundingClientRect().right))
    for (const right of plots) expect(right).toBeLessThanOrEqual(390)
  })
})
