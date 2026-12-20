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

interface Car { id: number; name: string; can_filter: number[]; [k: string]: unknown }
interface Scale { id: number; valid_from: string; scale: number; note: string | null }
interface Phone { device_id: string; upload_key_at: string | null }

/** What the mocked API holds for one test: it changes as the page saves, as the registry would. */
export interface ApiState {
  cars: Car[]
  scales: Record<number, Scale[]>
  phones: Phone[]
  /** every write the page sent: method, path and body */
  writes: { method: string; path: string; body: unknown }[]
}

/**
 * The app API from the recorded fixtures, as the registry answers: another user's or an unknown
 * drive is a 404, a drive with no rows has an empty track; cars, road scales and phone keys change
 * when the page writes them. Later page.route calls override it.
 */
export async function recordedApi(page: Page): Promise<ApiState> {
  const state: ApiState = {
    cars: fixture<Car[]>('vehicles'),
    scales: { 1: fixture<Scale[]>('road-scales-1'), 2: fixture<Scale[]>('road-scales-2') },
    phones: fixture<Phone[]>('devices'),
    writes: [],
  }
  let nextId = 100
  const byFrom = (a: Scale, b: Scale) => a.valid_from.localeCompare(b.valid_from)
  await page.route('**/api/app/**', async (route) => {
    const req = route.request()
    const url = new URL(req.url())
    const p = url.pathname.replace('/api/app', '')
    const method = req.method()
    const body = req.postData() ? JSON.parse(req.postData()!) : undefined
    if (method !== 'GET') state.writes.push({ method, path: p, body })
    if (p === '/me') return json(route, 200, fixture('me'))
    if (p === '/dbcs') return json(route, 200, fixture('dbcs'))
    if (p === '/vehicles' && method === 'POST') {
      const car = { ...body, can_filter: [...new Set<number>(body.can_filter)].sort((a, b) => a - b), id: nextId++,
        created_at: '2026-12-20T12:00:00Z', updated_at: '2026-12-20T12:00:00Z' }
      state.cars.push(car)
      return json(route, 201, car)
    }
    if (p === '/vehicles') return json(route, 200, [...state.cars].sort((a, b) => a.name.localeCompare(b.name)))
    const car = p.match(/^\/vehicles\/(\d+)$/)
    if (car) {
      const i = state.cars.findIndex((c) => c.id === Number(car[1]))
      if (i < 0) return json(route, 404, { detail: 'vehicle not found' })
      if (method === 'DELETE') {
        state.cars.splice(i, 1)
        return route.fulfill({ status: 204 })
      }
      state.cars[i] = { ...state.cars[i], ...body, updated_at: '2026-12-20T12:00:00Z' }
      return json(route, 200, state.cars[i])
    }
    const scales = p.match(/^\/vehicles\/(\d+)\/road-scales(?:\/(\d+))?$/)
    if (scales) {
      const carId = Number(scales[1])
      const list = (state.scales[carId] ??= [])
      if (method === 'POST') {
        const same = list.find((s) => Date.parse(s.valid_from) === Date.parse(body.valid_from))
        if (same) Object.assign(same, { scale: body.scale, note: body.note })
        else list.push({ ...body, id: nextId++ })
      }
      if (method === 'DELETE') state.scales[carId] = list.filter((s) => s.id !== Number(scales[2]))
      return json(route, 200, [...state.scales[carId]].sort(byFrom))
    }
    if (p === '/tracks') return json(route, 200, fixture('tracks'))
    if (p === '/tracks/discover') return json(route, 200, fixture('discover'))
    if (p === '/tracks/ingest') return json(route, 200, { ingested: [{ id: nextId++ }], skipped: [] })
    if (p === '/devices') return json(route, 200, state.phones)
    const key = p.match(/^\/devices\/([^/]+)\/upload-key$/)
    if (key && method === 'DELETE') {
      state.phones = state.phones.map((d) => (d.device_id === decodeURIComponent(key[1]) ? { ...d, upload_key_at: null } : d))
      return route.fulfill({ status: 204 })
    }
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
  return state
}

/** The usual start: blank tiles, signed in, the recorded API (its state, to see what the page wrote). */
export async function standard(page: Page): Promise<ApiState> {
  await blankTiles(page)
  await signedIn(page)
  return recordedApi(page)
}
