// A drive's route as the registry serves it (GET /sessions/{id}/track: one row a second with a
// GPS fix, values in `columns` order), and how it is coloured: the app's RouteTrack.kt, so the
// same drive shows the same colours on the phone and here.

import { KM_PER_MI, type Units, pressure } from './units'

/** One second's readings, wherever it was. */
export interface Readings {
  s: number
  kph: number | null
  rpm: number | null
  throttlePct: number | null
  brakeOn: boolean | null
  gear: number | null
  prndl: string | null
  brakeKpa: number | null
  /** g along the car, + speeding up; and across it, + turning right (null: can't tell left from right). */
  lonG: number | null
  latG: number | null
  /** Road level 1 Smooth to 5 Very rough, and the smoothed index; null where the second isn't rated. */
  road: number | null
  rough: number | null
}

/** A second with a GPS fix: a point of the route. */
export interface Point extends Readings {
  lat: number
  lon: number
}

/** One second as the API sends it: its values, in the order of the answer's `columns`. */
export type Row = (number | boolean | string | null)[]

export interface TrackResponse {
  source_session: string
  columns: string[]
  rows: Row[]
}

export interface Band {
  color: string
  label: string
}

/** Fixes further apart than this split the line (RouteTrack.MAX_GAP_S). */
export const MAX_GAP_S = 5

export const NO_VALUE: Band = { color: '#6E7681', label: 'no value' }
const NOT_RATED: Band = { color: NO_VALUE.color, label: 'not rated' }

/** Road levels 1-5 (road.py LEVELS), green to red. */
export const ROAD_BANDS: Band[] = [
  { color: '#2E7D32', label: 'Smooth' },
  { color: '#C0CA33', label: 'Good' },
  { color: '#F9A825', label: 'Fair' },
  { color: '#EF6C00', label: 'Rough' },
  { color: '#C62828', label: 'Very rough' },
]

const BRAKE_OFF: Band = { color: '#2E7D32', label: 'off' }
const BRAKE_ON: Band = { color: '#E53935', label: 'on' }
type Bands = [number, Band][]
/** Brake line pressure, kPa (RouteTrack.BRAKE_BANDS: below 20 is the pedal up). */
const BRAKE_BANDS: Bands = [
  [20, BRAKE_OFF], [70, { color: '#C0CA33', label: 'light' }], [110, { color: '#F9A825', label: 'medium' }],
  [150, { color: '#EF6C00', label: 'firm' }], [Infinity, { color: '#C62828', label: 'hard' }],
]
const THROTTLE_BANDS: Bands = [
  [10, { color: '#1565C0', label: '<10%' }], [30, { color: '#2E7D32', label: '10–30%' }],
  [60, { color: '#F9A825', label: '30–60%' }], [Infinity, { color: '#C62828', label: '60%+' }],
]
const RPM_BANDS: Bands = [
  [1500, { color: '#1565C0', label: '<1500' }], [2500, { color: '#2E7D32', label: '1500–2500' }],
  [3500, { color: '#F9A825', label: '2500–3500' }], [Infinity, { color: '#C62828', label: '3500+' }],
]
/** Combined g, along and across (RouteTrack.G_BANDS). */
const G_BANDS: Bands = [
  [0.1, { color: '#1565C0', label: '<0.1' }], [0.2, { color: '#2E7D32', label: '0.1–0.2' }],
  [0.35, { color: '#F9A825', label: '0.2–0.35' }], [Infinity, { color: '#C62828', label: '0.35+' }],
]
const GEAR_ORDER = ['P', 'R', 'N', '1', '2', '3', '4', '5', '6', '7', '8', '9', '10']
const GEAR_COLORS: Record<string, string> = {
  P: '#8B949E', R: '#E53935', N: '#D29922', 1: '#1565C0', 2: '#00897B', 3: '#2E7D32', 4: '#C0CA33',
  5: '#F9A825', 6: '#EF6C00', 7: '#AD1457', 8: '#6A1B9A',
}

/** Upper bounds in km/h: 20/40/55 mph, or 30/60/90 km/h. */
const SPEED_BANDS: Record<Units, Bands> = {
  imperial: [[20 * KM_PER_MI, { color: '#1565C0', label: '<20' }], [40 * KM_PER_MI, { color: '#2E7D32', label: '20–40' }],
    [55 * KM_PER_MI, { color: '#F9A825', label: '40–55' }], [Infinity, { color: '#C62828', label: '55+' }]],
  metric: [[30, { color: '#1565C0', label: '<30' }], [60, { color: '#2E7D32', label: '30–60' }],
    [90, { color: '#F9A825', label: '60–90' }], [Infinity, { color: '#C62828', label: '90+' }]],
}

export function speedBands(u: Units): Bands {
  return SPEED_BANDS[u]
}

function inBands(v: number, bands: Bands): Band {
  return (bands.find(([upper]) => v < upper) ?? bands[bands.length - 1])[1]
}

export function totalG(p: Readings): number | null {
  return p.lonG === null && p.latG === null ? null : Math.hypot(p.lonG ?? 0, p.latG ?? 0)
}

/** P/R/N from the selector; in Drive (or with no selector) the gear number. */
function gearBand(p: Readings): Band | null {
  let label: string
  if (p.prndl !== null && p.prndl !== 'D') label = p.prndl
  else if (p.gear !== null && p.gear >= 1 && p.gear <= 10) label = String(Math.trunc(p.gear))
  else return null
  return { color: GEAR_COLORS[label] ?? '#8B949E', label }
}

export type ColorBy = 'speed' | 'road' | 'gforce' | 'throttle' | 'brake' | 'gear' | 'rpm'

export const COLOR_BY: { id: ColorBy; label: string }[] = [
  { id: 'speed', label: 'Speed' },
  { id: 'road', label: 'Road' },
  { id: 'gforce', label: 'G-force' },
  { id: 'throttle', label: 'Throttle' },
  { id: 'brake', label: 'Brake' },
  { id: 'gear', label: 'Gear' },
  { id: 'rpm', label: 'RPM' },
]

/** The band a point falls in, or null where the vehicle gives no value. */
export function band(by: ColorBy, p: Readings, u: Units): Band | null {
  switch (by) {
    case 'speed': return p.kph === null ? null : inBands(p.kph, speedBands(u))
    case 'throttle': return p.throttlePct === null ? null : inBands(p.throttlePct, THROTTLE_BANDS)
    case 'brake':
      if (p.brakeKpa !== null) return inBands(p.brakeKpa, BRAKE_BANDS)
      return p.brakeOn === null ? null : p.brakeOn ? BRAKE_ON : BRAKE_OFF
    case 'gforce': {
      const t = totalG(p)
      return t === null ? null : inBands(t, G_BANDS)
    }
    case 'road': return p.road === null ? null : ROAD_BANDS[p.road - 1] ?? null
    case 'gear': return gearBand(p)
    case 'rpm': return p.rpm === null ? null : inBands(p.rpm, RPM_BANDS)
  }
}

/** The legend, in order; Gear lists the values this drive has. */
export function legend(by: ColorBy, u: Units, points: Point[]): Band[] {
  switch (by) {
    case 'speed': return speedBands(u).map(([, b]) => b)
    case 'throttle': return THROTTLE_BANDS.map(([, b]) => b)
    case 'brake': return points.some((p) => p.brakeKpa !== null) ? BRAKE_BANDS.map(([, b]) => b) : [BRAKE_OFF, BRAKE_ON]
    case 'gforce': return G_BANDS.map(([, b]) => b)
    case 'road': return [...ROAD_BANDS, NOT_RATED]
    case 'rpm': return RPM_BANDS.map(([, b]) => b)
    case 'gear': {
      const seen = new Map<string, Band>()
      for (const p of points) {
        const b = gearBand(p)
        if (b && !seen.has(b.label)) seen.set(b.label, b)
      }
      const rank = (l: string) => (GEAR_ORDER.indexOf(l) < 0 ? 99 : GEAR_ORDER.indexOf(l))
      return [...seen.values()].sort((a, b) => rank(a.label) - rank(b.label))
    }
  }
}

/**
 * Whether any point has a value to colour by. G-force needs cornering: without it (the drive's
 * headings couldn't tell left from right) a hard corner would look calm, as the app has it.
 */
export function has(by: ColorBy, points: Point[]): boolean {
  if (by === 'gforce') return points.some((p) => p.latG !== null)
  return points.some((p) => band(by, p, 'imperial') !== null)
}

export interface Run {
  band: Band
  points: Point[]
}

/**
 * The route as lines: one per run of consecutive points in the same band, split where fixes are
 * more than MAX_GAP_S apart. A run ends on the next band's first point, so the line is unbroken.
 */
export function runs(points: Point[], by: ColorBy, u: Units): Run[] {
  const out: Run[] = []
  let run: Point[] = []
  let current: Band | null = null
  const flush = () => {
    if (run.length >= 2 && current) out.push({ band: current, points: run })
  }
  points.forEach((p, i) => {
    const b = band(by, p, u) ?? NO_VALUE
    const prev = points[i - 1]
    if (!prev) {
      run = [p]
      current = b
    } else if (p.s - prev.s > MAX_GAP_S) {
      flush()
      run = [p]
      current = b
    } else if (!current || b.color !== current.color || b.label !== current.label) {
      run.push(p)
      flush()
      run = [p]
      current = b
    } else {
      run.push(p)
    }
  })
  flush()
  return out
}

/** Reads one named value of a row: null when it isn't a number, or the answer has no such column. */
export function numbers(columns: string[], name: string): (r: Row) => number | null {
  const i = columns.indexOf(name)
  return (r) => (i < 0 || typeof r[i] !== 'number' ? null : r[i])
}

/** Reads a row's readings by the answer's `columns`; null for a row without its time. */
export function readings(columns: string[]): (r: Row) => Readings | null {
  const of = (name: string) => numbers(columns, name)
  const [s, kph, rpm, throttle, gear, brakeKpa, lonG, latG, road, rough] = [
    of('s'), of('speed_kph'), of('rpm'), of('throttle_pct'), of('gear'), of('brake_kpa'), of('lon_g'), of('lat_g'),
    of('road'), of('rough')]
  const [brakeOn, prndl] = [columns.indexOf('brake_on'), columns.indexOf('prndl')]
  return (r) => {
    const at = s(r)
    if (at === null) return null
    const on = r[brakeOn]
    const selector = r[prndl]
    const level = road(r)
    return {
      s: at, kph: kph(r), rpm: rpm(r), throttlePct: throttle(r),
      brakeOn: typeof on === 'boolean' ? on : null,
      gear: gear(r),
      prndl: typeof selector === 'string' ? selector : null,
      brakeKpa: brakeKpa(r), lonG: lonG(r), latG: latG(r),
      road: level !== null && Number.isInteger(level) && level >= 1 && level <= ROAD_BANDS.length ? level : null,
      rough: rough(r),
    }
  }
}

export function parseTrack(t: TrackResponse): Point[] {
  const read = readings(t.columns)
  const [lat, lon] = [numbers(t.columns, 'lat'), numbers(t.columns, 'lon')]
  return t.rows.flatMap((r) => {
    const second = read(r)
    const [y, x] = [lat(r), lon(r)]
    return second === null || y === null || x === null ? [] : [{ ...second, lat: y, lon: x }]
  })
}

/** The point nearest drive time s (points in time order), or null with none. */
export function pointAt<T extends Readings>(points: T[], s: number): T | null {
  if (points.length === 0) return null
  let lo = 0
  let hi = points.length - 1
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (points[mid].s < s) lo = mid + 1
    else hi = mid
  }
  const after = points[lo]
  const before = points[lo - 1]
  return before && s - before.s <= after.s - s ? before : after
}

/** The g-g plot's reach: the largest g on it rounded up to a quarter, at least half a g. */
export function gScale(points: Readings[]): number {
  const peak = points.reduce(
    (m, p) => (p.lonG !== null && p.latG !== null ? Math.max(m, Math.abs(p.lonG), Math.abs(p.latG)) : m), 0)
  return Math.max(0.5, Math.ceil(peak / 0.25 - 1e-9) * 0.25)
}

/** "slowing 0.31 g · turning right 0.22 g" for the cursor; null without g. */
export function gText(p: Readings): string | null {
  const fmt = (x: number) => `${Math.abs(x).toFixed(2)} g`
  const parts = [
    p.lonG === null ? null : p.lonG < 0 ? `slowing ${fmt(p.lonG)}` : `speeding up ${fmt(p.lonG)}`,
    p.latG === null ? null : p.latG < 0 ? `turning left ${fmt(p.latG)}` : `turning right ${fmt(p.latG)}`,
  ].filter(Boolean)
  return parts.length ? parts.join(' · ') : null
}

/** "braking 14.7 psi (light)" for the cursor; from the on/off flag where there is no pressure. */
export function brakeText(p: Readings, u: Units): string | null {
  const b = band('brake', p, u)
  if (!b) return null
  if (p.brakeKpa === null) return p.brakeOn ? 'braking' : 'brake off'
  return b.label === 'off' ? 'brake off' : `braking ${pressure(p.brakeKpa, u)} (${b.label})`
}

/** "Road 4 of 5 · Rough" for the cursor; null where the second isn't rated. */
export function roadText(p: Readings): string | null {
  if (p.road === null) return null
  return `Road ${p.road} of ${ROAD_BANDS.length} · ${ROAD_BANDS[p.road - 1].label}`
}
