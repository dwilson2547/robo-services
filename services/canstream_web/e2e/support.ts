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
interface Person { id: number; name: string; email: string | null }
export interface MockShare {
  id: number; kind: 'drive' | 'car'; source_session: string | null; started_at: string | null; vehicle_id: number | null
  vehicle_name: string | null; owner: Person; grantee: Person; include_live: boolean; ends_at: string | null
  created_at: string; active: boolean; hidden: boolean; waiting: boolean
}
interface Zone { id: number; name: string; lat: number; lon: number; radius_m: number; created_at: string; updated_at: string }
interface Drive {
  source_session: string; state: string; started_at: string | null; ended_at: string | null; vehicle_id: number | null
  owner: Person | null; shared_with: Person[]; last_heard_at: string | null; watching: string[]
}

/** What the mocked API holds for one test: it changes as the page saves, as the registry would. */
export interface ApiState {
  cars: Car[]
  scales: Record<number, Scale[]>
  phones: Phone[]
  shares: { by_me: MockShare[]; with_me: MockShare[] }
  zones: Zone[]
  /** who /people finds, whatever the query (two letters or more) */
  people: Person[]
  /** what a test changes about recorded drives, by id: over, not heard for a while, watched */
  drives: Record<string, Partial<Drive>>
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
    shares: fixture('shares'),
    zones: fixture<Zone[]>('zones'),
    people: fixture<Person[]>('people-other'),
    drives: {},
    writes: [],
  }
  const me = fixture<Person>('me')
  const now = '2026-12-20T12:00:00Z'
  const asNow = (d: Drive) => ({ ...d, ...state.drives[d.source_session] })
  const drives = () => fixture<Drive[]>('sessions').map(asNow)
  /** who active shares let see one of my drives, as the registry works it out */
  const audienceOf = (d: Drive) => state.shares.by_me
    .filter((s) => s.active && (s.source_session === d.source_session || (s.kind === 'car' && s.vehicle_id === d.vehicle_id)))
    .map((s) => s.grantee)
  const withAudience = (d: Drive) => (d.owner ? d : { ...d, shared_with: audienceOf(d) })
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
      const whose = url.searchParams.get('whose') ?? 'mine'
      const hidden = new Set(state.shares.with_me.filter((s) => s.hidden).map((s) => s.source_session))
      const rows = drives()
        .filter((d) => whose === 'all' ? !hidden.has(d.source_session) : whose === 'shared' ? d.owner && !hidden.has(d.source_session) : !d.owner)
        .filter((d) => !car || d.vehicle_id === Number(car))
        .filter((d) => url.searchParams.get('recording') !== 'true' || d.state === 'open')
      return json(route, 200, rows.map(withAudience))
    }
    if (p === '/people') {
      const q = url.searchParams.get('q') ?? ''
      return json(route, 200, q.trim().length < 2 ? [] : state.people)
    }
    if (p === '/shares' && method === 'POST') {
      const drive = body.source_session ? drives().find((d) => d.source_session === body.source_session && !d.owner) : null
      const car = body.vehicle_id ? state.cars.find((c) => c.id === body.vehicle_id) : null
      if (!drive && !car) return json(route, 404, { detail: body.source_session ? 'session not found' : 'vehicle not found' })
      if (body.ends_at && Date.parse(body.ends_at) <= Date.now()) {
        return json(route, 422, { detail: [{ loc: ['body', 'ends_at'], msg: 'The end has to be in the future', type: 'value_error' }] })
      }
      const taken = state.shares.by_me.filter((s) => s.active && body.grantee_ids.includes(s.grantee.id)
        && (drive ? s.source_session === drive.source_session : s.kind === 'car' && s.vehicle_id === car!.id))
      if (taken.length) return json(route, 409, { detail: `${taken.map((s) => s.grantee.name).join(', ')} already has access` })
      const made: MockShare[] = body.grantee_ids.map((gid: number) => ({
        id: nextId++, kind: drive ? 'drive' : 'car', source_session: drive?.source_session ?? null,
        started_at: drive?.started_at ?? null, vehicle_id: drive ? drive.vehicle_id : car!.id,
        vehicle_name: drive ? (state.cars.find((c) => c.id === drive.vehicle_id)?.name ?? null) : car!.name,
        owner: me, grantee: state.people.find((x) => x.id === gid)!, include_live: body.include_live,
        ends_at: body.ends_at, created_at: now, active: true, hidden: false,
        waiting: drive?.state === 'open' && !body.include_live,
      }))
      state.shares.by_me = [...made, ...state.shares.by_me]
      return json(route, 201, made)
    }
    if (p === '/shares') return json(route, 200, state.shares)
    const shareRoute = p.match(/^\/shares\/(\d+)(\/hidden)?$/)
    if (shareRoute) {
      const sid = Number(shareRoute[1])
      if (shareRoute[2]) {
        const s = state.shares.with_me.find((x) => x.id === sid)
        if (!s) return json(route, 404, { detail: 'share not found' })
        s.hidden = body.hidden
        return json(route, 200, s)
      }
      const s = state.shares.by_me.find((x) => x.id === sid)
      if (!s) return json(route, 404, { detail: 'share not found' })
      if (method === 'DELETE') {
        state.shares.by_me = state.shares.by_me.filter((x) => x.id !== sid)
        return route.fulfill({ status: 204 })
      }
      const recording = drives().some((d) => d.source_session === s.source_session && d.state === 'open')
      Object.assign(s, { include_live: body.include_live, ends_at: body.ends_at, active: true, waiting: recording && !body.include_live })
      return json(route, 200, s)
    }
    if (p === '/zones' && method === 'POST') {
      const z = { ...body, id: nextId++, created_at: now, updated_at: now }
      state.zones.push(z)
      return json(route, 201, z)
    }
    if (p === '/zones') return json(route, 200, [...state.zones].sort((a, b) => a.name.localeCompare(b.name)))
    const zoneRoute = p.match(/^\/zones\/(\d+)$/)
    if (zoneRoute) {
      const i = state.zones.findIndex((z) => z.id === Number(zoneRoute[1]))
      if (i < 0) return json(route, 404, { detail: 'zone not found' })
      if (method === 'DELETE') {
        state.zones.splice(i, 1)
        return route.fulfill({ status: 204 })
      }
      state.zones[i] = { ...state.zones[i], ...body, updated_at: now }
      return json(route, 200, state.zones[i])
    }
    const m = p.match(/^\/sessions\/([^/]+)(?:\/(summary|track))?$/)
    if (m) {
      const [, id, part] = m
      const file = path.join(FIXTURES, `${part ?? 'session'}-${decodeURIComponent(id)}.json`)
      if (req.method() === 'DELETE') return route.fulfill({ status: 204 })
      if (!part && fs.existsSync(file)) return json(route, 200, withAudience(asNow(JSON.parse(fs.readFileSync(file, 'utf8')))))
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
