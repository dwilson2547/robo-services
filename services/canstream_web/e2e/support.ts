import fs from 'node:fs'
import path from 'node:path'

import type { Page, Route } from '@playwright/test'

const FIXTURES = path.join(path.dirname(new URL(import.meta.url).pathname), 'fixtures')

export function fixture<T = unknown>(name: string): T {
  return JSON.parse(fs.readFileSync(path.join(FIXTURES, `${name}.json`), 'utf8')) as T
}

const PNG_1PX = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64')

/** Map tiles from a blank image: the tests stay off the internet and off OpenStreetMap's servers. */
export async function blankTiles(page: Page): Promise<void> {
  await page.route('https://tile.openstreetmap.org/**', (r) => r.fulfill({ contentType: 'image/png', body: PNG_1PX }))
}

/** Signed in already: a current access token in the browser, as after a sign-in. Once per test. */
export async function signedIn(page: Page): Promise<void> {
  await page.addInitScript(() => {
    if (sessionStorage.getItem('test.seeded')) return
    sessionStorage.setItem('test.seeded', '1')
    localStorage.setItem('canstream.auth',
      JSON.stringify({ accessToken: 'test-access', refreshToken: 'test-refresh', expiresAt: Date.now() + 3_600_000 }))
  })
}

const json = (route: Route, status: number, body: unknown) =>
  route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })

/**
 * The app API from the recorded fixtures, as the registry answers: another user's or an unknown
 * drive is a 404, a drive with no rows has an empty track. Later page.route calls override it.
 */
export async function recordedApi(page: Page): Promise<void> {
  await page.route('**/api/app/**', async (route) => {
    const req = route.request()
    const url = new URL(req.url())
    const p = url.pathname.replace('/api/app', '')
    if (p === '/me') return json(route, 200, fixture('me'))
    if (p === '/vehicles') return json(route, 200, fixture('vehicles'))
    if (p === '/sessions') {
      const car = url.searchParams.get('vehicle_id')
      const all = fixture<{ vehicle_id: number | null }[]>('sessions')
      return json(route, 200, car ? all.filter((s) => s.vehicle_id === Number(car)) : all)
    }
    const m = p.match(/^\/sessions\/([^/]+)(?:\/(summary|track))?$/)
    if (m) {
      const [, id, part] = m
      const file = path.join(FIXTURES, `${part ?? 'session'}-${decodeURIComponent(id)}.json`)
      if (req.method() === 'DELETE') return route.fulfill({ status: 204 })
      if (fs.existsSync(file)) return json(route, 200, JSON.parse(fs.readFileSync(file, 'utf8')))
      if (part === 'track' && fs.existsSync(path.join(FIXTURES, `session-${id}.json`))) {
        return json(route, 200, { source_session: id, columns: fixture<{ columns: string[] }>('track-stack-a').columns, rows: [] })
      }
      return json(route, 404, { detail: part === 'summary' ? 'no summary yet' : 'session not found' })
    }
    return json(route, 404, { detail: 'not found' })
  })
}

/** The usual start: blank tiles, signed in, the recorded API. */
export async function standard(page: Page): Promise<void> {
  await blankTiles(page)
  await signedIn(page)
  await recordedApi(page)
}
