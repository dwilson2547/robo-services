import { type Page, expect, test } from '@playwright/test'

import { type ApiState, standard } from './support'

let api: ApiState

test.beforeEach(async ({ page }) => {
  api = await standard(page)
})

const editor = (page: Page) => page.locator('.editor-pane')
const field = (page: Page, name: string) => editor(page).getByRole('textbox', { name, exact: true })
const carLink = (page: Page, name: string) => page.getByRole('navigation', { name: 'Your cars' }).getByRole('link', { name: new RegExp(`^${name}`) })

/** A gate the test opens: a request held on it stays in flight, as on a slow network, until then. */
function gate() {
  let open!: () => void
  const shut = new Promise<void>((r) => (open = r))
  return { shut, open }
}

test('lists the cars with their current road scale and last drive', async ({ page }) => {
  await page.goto('/cars')
  // the recorded stack: Second car has ×2.4 from Nov 24 and no drives; Test car has the drives
  await expect(carLink(page, 'Second car')).toContainText('Road scale ×2.4 · No drives yet')
  await expect(carLink(page, 'Test car')).toContainText('2020 Make Model')
  await expect(carLink(page, 'Test car')).toContainText(/Road scale ×1 · Last drive \w+ \d+, 2026/)
  await expect(page.getByText('Pick a car')).toBeVisible()
})

test('opens a car with every field the registry keeps', async ({ page }) => {
  await page.goto('/cars')
  await carLink(page, 'Test car').click()
  await expect(page).toHaveURL(/\/cars\/1$/)
  await expect(field(page, 'Name')).toHaveValue('Test car')
  await expect(field(page, 'Year')).toHaveValue('2020')
  await expect(field(page, 'Make')).toHaveValue('Make')
  await expect(field(page, 'Model')).toHaveValue('Model')
  await expect(page.getByRole('combobox', { name: /^DBC/ })).toHaveValue('Test DBC A')
  await expect(editor(page).getByText('Made up for the tests')).toBeVisible()
  // as the app writes it
  await expect(field(page, 'CAN filter')).toHaveValue('C9, 3E9')
  await expect(field(page, 'Notes')).toHaveValue('')
  await expect(page.getByRole('link', { name: 'Its drives' })).toHaveAttribute('href', '/?car=1')
  await expect(page.getByRole('button', { name: 'Save' })).toBeDisabled()
})

test('saves every field, and the list and editor show the saved car at once', async ({ page }) => {
  await page.goto('/cars/1')
  await field(page, 'Name').fill('Test car 2')
  await field(page, 'CAN filter').fill('0x3e9 c9, 1E5 c9')
  await field(page, 'Notes').fill('Dongle under the dash')
  const dbc = page.getByRole('combobox', { name: /^DBC/ })
  await dbc.click()
  await dbc.fill('dbc b')
  await expect(page.getByRole('option')).toHaveText(['Test DBC B'])
  await page.keyboard.press('Enter')
  await expect(page.getByText('Unsaved changes')).toBeVisible()
  await page.getByRole('button', { name: 'Save' }).click()

  await expect(page.getByRole('status').filter({ hasText: 'Saved Test car 2' })).toBeVisible()
  const put = api.writes.find((w) => w.method === 'PUT')!
  expect(put.path).toBe('/vehicles/1')
  // the whole car, so the save never drops a field
  expect(put.body).toEqual({
    name: 'Test car 2', year: 2020, make: 'Make', model: 'Model', can_filter: [0xc9, 0x1e5, 0x3e9], dbc_id: 2,
    notes: 'Dongle under the dash',
  })
  await expect(field(page, 'CAN filter')).toHaveValue('C9, 1E5, 3E9')
  await expect(carLink(page, 'Test car 2')).toBeVisible()
  await expect(page.getByText('All changes saved')).toBeVisible()
})

test('a car with no DBC says what None means', async ({ page }) => {
  await page.goto('/cars/2')
  await expect(page.getByRole('combobox', { name: /^DBC/ })).toHaveValue('None')
  await expect(page.getByText('None? Drives still record, without decoded signals.')).toBeVisible()
})

test('shows what is wrong at each field, and sends nothing until it is right', async ({ page }) => {
  await page.goto('/cars/1')
  await field(page, 'Name').fill(' ')
  await field(page, 'Year').fill('1850')
  await field(page, 'CAN filter').fill('C9, zz')
  await page.getByRole('button', { name: 'Save' }).click()
  await expect(editor(page).locator('.field-error')).toHaveText([
    'Give the car a name', 'A year from 1900 to 2100', '"zz" isn\'t a hex CAN id',
  ])
  await expect(field(page, 'Year')).toHaveAttribute('aria-invalid', 'true')
  await field(page, 'CAN filter').fill(Array.from({ length: 65 }, (_, i) => (0x100 + i).toString(16)).join(' '))
  await expect(editor(page).getByText('65 ids: the dongle takes at most 64')).toBeVisible()
  await field(page, 'CAN filter').fill('20000000')
  await expect(editor(page).getByText('20000000 is above 1FFFFFFF, the largest CAN id')).toBeVisible()
  expect(api.writes).toEqual([])
})

test('a save the server refuses keeps the form and shows why at the field it names', async ({ page }) => {
  await page.route('**/api/app/vehicles/1', (r) => r.request().method() === 'PUT'
    ? r.fulfill({ status: 422, contentType: 'application/json',
      body: JSON.stringify({ detail: [{ loc: ['body', 'make'], msg: 'String should have at most 100 characters', type: 'string_too_long' }] }) })
    : r.fallback())
  await page.goto('/cars/1')
  await field(page, 'Make').fill('Other make')
  await page.getByRole('button', { name: 'Save' }).click()
  await expect(editor(page).getByText('String should have at most 100 characters')).toBeVisible()
  await expect(editor(page).getByText('The server refused the save: see the fields marked.')).toBeVisible()
  await expect(field(page, 'Make')).toHaveValue('Other make')
  await expect(page.getByText('Unsaved changes')).toBeVisible()
})

test('a DBC gone from the server is shown at the DBC field', async ({ page }) => {
  await page.route('**/api/app/vehicles/1', (r) => r.request().method() === 'PUT'
    ? r.fulfill({ status: 422, contentType: 'application/json', body: JSON.stringify({ detail: 'unknown dbc_id' }) })
    : r.fallback())
  await page.goto('/cars/1')
  await field(page, 'Notes').fill('x')
  await page.getByRole('button', { name: 'Save' }).click()
  await expect(editor(page).getByText("That DBC isn't on the server any more. Pick another.")).toBeVisible()
})

test('leaving with unsaved changes asks first', async ({ page }) => {
  await page.goto('/cars/1')
  await field(page, 'Notes').fill('not saved')
  await carLink(page, 'Second car').click()
  const dialog = page.getByRole('alertdialog', { name: 'Discard your changes?' })
  await expect(dialog).toContainText('Test car has unsaved changes.')
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(page).toHaveURL(/\/cars\/1$/)
  await expect(field(page, 'Notes')).toHaveValue('not saved')

  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Drives' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Discard' }).click()
  await expect(page).toHaveURL(/\/$/)
  expect(api.writes).toEqual([])
})

test('discard puts the saved car back', async ({ page }) => {
  await page.goto('/cars/1')
  await field(page, 'Name').fill('Changed')
  await page.getByRole('button', { name: 'Discard' }).click()
  await expect(field(page, 'Name')).toHaveValue('Test car')
  await expect(page.getByRole('button', { name: 'Save' })).toBeDisabled()
})

test('adds a car and opens it', async ({ page }) => {
  await page.goto('/cars')
  await page.getByRole('link', { name: 'Add a car' }).click()
  await expect(page.getByRole('heading', { name: 'New car' })).toBeVisible()
  // no road scale for a car that doesn't exist yet
  await expect(page.getByRole('heading', { name: 'Road scale' })).toHaveCount(0)
  await field(page, 'Name').fill('Third car')
  await field(page, 'Year').fill('2014')
  await page.getByRole('button', { name: 'Add car' }).click()
  await expect(page).toHaveURL(/\/cars\/100$/)
  await expect(page.getByRole('heading', { name: 'Third car', level: 2 })).toBeVisible()
  await expect(carLink(page, 'Third car')).toContainText('2014')
  expect(api.writes[0]).toEqual({ method: 'POST', path: '/vehicles', body: {
    name: 'Third car', year: 2014, make: null, model: null, can_filter: [], dbc_id: null, notes: null,
  } })
})

test('leaving while a new car is saved stays where the user went', async ({ page }) => {
  const post = gate()
  await page.route('**/api/app/vehicles', async (r) => {
    if (r.request().method() === 'POST') await post.shut
    return r.fallback()
  })
  await page.goto('/cars/new')
  await field(page, 'Name').fill('Third car')
  await page.getByRole('button', { name: 'Add car' }).click()
  await page.getByRole('navigation').getByRole('link', { name: 'Tracks' }).click()
  await expect(page).toHaveURL(/\/tracks$/)
  post.open()
  await expect.poll(() => api.cars.length).toBe(3)
  // the save landing must not pull the user back to the car
  await page.waitForTimeout(300)
  await expect(page).toHaveURL(/\/tracks$/)
  await page.getByRole('navigation').getByRole('link', { name: 'Cars' }).click()
  await expect(carLink(page, 'Third car')).toBeVisible()
})

test('deletes a car only after confirming, saying what happens to its drives', async ({ page }) => {
  await page.goto('/cars/2')
  await page.getByRole('button', { name: 'Delete car…' }).click()
  const dialog = page.getByRole('alertdialog', { name: 'Delete Second car?' })
  await expect(dialog).toContainText('Its drives stay; their road levels go back to ×1')
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  expect(api.writes).toEqual([])

  await page.getByRole('button', { name: 'Delete car…' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete car' }).click()
  await expect(page).toHaveURL(/\/cars$/)
  await expect(carLink(page, 'Second car')).toHaveCount(0)
  await expect(page.getByRole('status').filter({ hasText: 'Deleted Second car' })).toBeVisible()
})

test('going back while a car is deleted stays where the user went', async ({ page }) => {
  const del = gate()
  await page.route('**/api/app/vehicles/2', async (r) => {
    if (r.request().method() === 'DELETE') await del.shut
    return r.fallback()
  })
  await page.goto('/tracks')
  await page.getByRole('navigation').getByRole('link', { name: 'Cars' }).click()
  await carLink(page, 'Second car').click()
  await page.getByRole('button', { name: 'Delete car…' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete car' }).click()
  await page.goBack()
  await page.goBack()
  await expect(page).toHaveURL(/\/tracks$/)
  del.open()
  await expect.poll(() => api.cars.length).toBe(1)
  await page.waitForTimeout(300)
  await expect(page).toHaveURL(/\/tracks$/)
})

test('a delete that fails stays in the dialog with the reason', async ({ page }) => {
  await page.route('**/api/app/vehicles/2', (r) => r.request().method() === 'DELETE'
    ? r.fulfill({ status: 503, contentType: 'text/html', body: '<html>down</html>' }) : r.fallback())
  await page.goto('/cars/2')
  await page.getByRole('button', { name: 'Delete car…' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete car' }).click()
  await expect(page.getByRole('alertdialog')).toContainText('The server answered 503. Try again shortly.')
  await expect(carLink(page, 'Second car')).toBeVisible()
})

test('no cars yet says how to add one', async ({ page }) => {
  await page.route('**/api/app/vehicles', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '[]' }))
  await page.goto('/cars')
  await expect(page.getByText('No cars yet')).toBeVisible()
  await expect(page.getByRole('link', { name: 'Add a car' })).toBeVisible()
})

test('a car list that fails to load can be retried', async ({ page }) => {
  let fail = true
  await page.route('**/api/app/vehicles', (r) => (fail
    ? r.fulfill({ status: 500, contentType: 'application/json', body: '{"detail":"boom"}' }) : r.fallback()))
  await page.goto('/cars')
  await expect(page.getByText("Couldn't load your cars")).toBeVisible()
  fail = false
  await page.getByRole('button', { name: 'Try again' }).click()
  await expect(carLink(page, 'Test car')).toBeVisible()
})

test('an unknown car says so', async ({ page }) => {
  await page.goto('/cars/999')
  await expect(page.getByText('No such car')).toBeVisible()
})

test.describe('road scale', () => {
  const scales = (page: Page) => page.locator('table.scales tbody tr')
  const scaleField = (page: Page, name: string) => page.locator('.scale-add').getByRole('textbox', { name, exact: true })

  test('lists the entries over the ×1 baseline', async ({ page }) => {
    await page.goto('/cars/2')
    await expect(scales(page)).toHaveText([/×2\.4\s*Nov 24, 2026\s*test mount/, /×1\s*Before that\s*Baseline/])
  })

  test('checks the factor, then adds an entry from the start of the chosen day here', async ({ page }) => {
    await page.goto('/cars/1')
    await expect(scales(page)).toHaveText([/×1\s*Always\s*Baseline/])
    await scaleField(page, 'Factor').fill('7')
    await expect(page.getByText('Factor must be between 0.2 and 5.')).toBeVisible()
    await page.locator('.scale-add').getByRole('button', { name: 'Add' }).click()
    expect(api.writes).toEqual([])

    await scaleField(page, 'Factor').fill('1.5')
    await scaleField(page, 'From').fill('2026-12-01')
    await scaleField(page, 'Note').fill('new mount')
    await page.locator('.scale-add').getByRole('button', { name: 'Add' }).click()
    // shown at once, not after a reload
    await expect(scales(page)).toHaveText([/×1\.5\s*Dec 1, 2026\s*new mount/, /×1\s*Before that\s*Baseline/])
    expect(api.writes).toEqual([{ method: 'POST', path: '/vehicles/1/road-scales',
      body: { valid_from: '2026-12-01T00:00:00.000Z', scale: 1.5, note: 'new mount' } }])
    // and the list's line follows
    await expect(carLink(page, 'Test car')).toContainText('Road scale ×1.5')
  })

  test('the same day again changes that entry', async ({ page }) => {
    await page.goto('/cars/2')
    await scaleField(page, 'From').fill('2026-11-24')
    await scaleField(page, 'Factor').fill('2.6')
    await expect(page.getByText('That day already has an entry: saving changes it.')).toBeVisible()
    await page.locator('.scale-add').getByRole('button', { name: 'Change ×2.4' }).click()
    await expect(scales(page)).toHaveText([/×2\.6\s*Nov 24, 2026/, /×1\s*Before that/])
  })

  test('removing an entry asks first', async ({ page }) => {
    await page.goto('/cars/2')
    await page.getByRole('button', { name: 'Remove…' }).click()
    const dialog = page.getByRole('alertdialog', { name: 'Remove ×2.4 from Nov 24, 2026?' })
    await expect(dialog).toContainText('re-rated')
    await dialog.getByRole('button', { name: 'Cancel' }).click()
    expect(api.writes).toEqual([])
    await page.getByRole('button', { name: 'Remove…' }).click()
    await page.getByRole('alertdialog').getByRole('button', { name: 'Remove' }).click()
    await expect(scales(page)).toHaveText([/×1\s*Always\s*Baseline/])
    await expect(carLink(page, 'Second car')).toContainText('Road scale ×1')
  })

  test('a refused entry shows the reason at its field', async ({ page }) => {
    await page.route('**/api/app/vehicles/1/road-scales', (r) => r.request().method() === 'POST'
      ? r.fulfill({ status: 422, contentType: 'application/json',
        body: JSON.stringify({ detail: [{ loc: ['body', 'note'], msg: 'String should have at most 500 characters' }] }) })
      : r.fallback())
    await page.goto('/cars/1')
    await scaleField(page, 'Factor').fill('1.2')
    await page.locator('.scale-add').getByRole('button', { name: 'Add' }).click()
    await expect(page.locator('.scale-add').getByText('String should have at most 500 characters')).toBeVisible()
    await expect(scaleField(page, 'Factor')).toHaveValue('1.2')
  })

  test('a road-scale list that fails to load says so in its section', async ({ page }) => {
    await page.route('**/api/app/vehicles/2/road-scales', (r) => r.fulfill({ status: 500, contentType: 'application/json', body: '{"detail":"boom"}' }))
    await page.goto('/cars/2')
    await expect(page.getByText("Couldn't load the road scales")).toBeVisible()
    // the rest of the car still works
    await expect(field(page, 'Name')).toHaveValue('Second car')
  })

  test("the list's own older fetch doesn't undo a change made in the editor", async ({ page }) => {
    // the list fetches each car's entries while the editor fetches its own: the editor's (a child's
    // effect) goes first, so the second is the list's. It is answered after the change, with what it
    // read before it.
    const late = gate()
    let gets = 0
    let answered = false
    await page.route('**/api/app/vehicles/2/road-scales', async (r) => {
      if (r.request().method() !== 'GET' || ++gets !== 2) return r.fallback()
      const before = JSON.stringify(api.scales[2])
      await late.shut
      await r.fulfill({ contentType: 'application/json', body: before })
      answered = true
    })
    // and this car's drives can't be loaded: the change must not turn that into "No drives yet"
    await page.route((u) => u.pathname === '/api/app/sessions' && u.searchParams.get('vehicle_id') === '2',
      (r) => r.fulfill({ status: 500, contentType: 'application/json', body: '{"detail":"boom"}' }))
    await page.goto('/cars/2')
    await expect(scales(page)).toHaveText([/×2\.4/, /×1\s*Before that/])
    await scaleField(page, 'Factor').fill('1.5')
    await scaleField(page, 'From').fill('2026-12-01')
    await page.locator('.scale-add').getByRole('button', { name: 'Add' }).click()
    await expect(scales(page).first()).toContainText('×1.5')
    await expect(carLink(page, 'Second car')).toContainText("Road scale ×1.5 · Couldn't load its drives")
    late.open()
    await expect.poll(() => answered).toBe(true)
    await page.waitForTimeout(300)
    await expect(carLink(page, 'Second car')).toContainText("Road scale ×1.5 · Couldn't load its drives")
  })
})
