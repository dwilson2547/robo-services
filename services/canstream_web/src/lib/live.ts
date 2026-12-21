// A drive while it is being recorded: the registry's live stream (GET /sessions/{id}/live,
// services/registry/app/services/live.py) read into the seconds the page shows, and what the live
// page works out from them. A viewer is sent the drive so far (`start`), then the seconds that are
// new, changed or gone (`update`), and an `end` with its reason. What the page holds always equals
// what the drive page would show at that moment.

import type { Hit } from './summary'
import { type Point, type Readings, type Row, numbers, readings, totalG } from './track'

/** One second of a live drive. The owner also sees the seconds without a GPS fix. */
export interface Second extends Readings {
  lat: number | null
  lon: number | null
  coolantC: number | null
  /** IMU samples the dongle sent in this second. */
  imuSamples: number | null
}

interface HitOut {
  s: number
  lat: number | null
  lon: number | null
  peak_g: number
  kph: number | null
}

interface News {
  /** new and changed seconds, known by their time in the drive */
  rows: Row[]
  /** seconds no longer in the drive as this viewer sees it, by the same time */
  gone: number[]
  /** the drive's road hits so far; left out while they stay the same */
  hits?: HitOut[]
  /** how far the newest second is behind now, and how long ago the last one was written; null before any */
  behind_s: number | null
  quiet_s: number | null
  /** the car is out of this viewer's sight: in a place its owner keeps private, or without a GPS fix */
  withheld: boolean
  /** on your own drive: who else is watching */
  watching: string[]
}

/** over: the drive ended; gone: it can't be watched any more; renew: connect again with a fresh sign-in. */
export type EndReason = 'over' | 'gone' | 'renew'

export type LiveMessage =
  | ({ event: 'start'; columns: string[] } & News)
  | ({ event: 'update' } & News)
  | { event: 'end'; reason: EndReason }

/** The drive as sent so far. */
export interface Live {
  columns: string[]
  /** in drive order; an unchanged second stays the same object from one message to the next */
  seconds: Second[]
  hits: Hit[]
  behindS: number | null
  quietS: number | null
  withheld: boolean
  watching: string[]
  /** when the last message came, on this browser's clock (ms) */
  heardAt: number
}

/** Server-sent events as text comes in, cut anywhere: each call gives the messages that are complete. */
export function eventReader(): (text: string) => LiveMessage[] {
  let rest = ''
  return (text) => {
    const blocks = (rest + text).split('\n\n')
    rest = blocks.pop()!
    return blocks.flatMap((block) => {
      let event = ''
      let data = ''
      for (const line of block.split('\n')) {
        if (line.startsWith('event: ')) event = line.slice(7)
        if (line.startsWith('data: ')) data += line.slice(6)
      }
      // a kind of message this page doesn't know (a newer registry) is passed over
      if (event !== 'start' && event !== 'update' && event !== 'end') return []
      return [{ event, ...(JSON.parse(data) as object) } as LiveMessage]
    })
  }
}

/** What the page holds after a message that came at `now`. An update before any start can't be read. */
export function received(live: Live | null, m: Exclude<LiveMessage, { event: 'end' }>, now: number): Live {
  const columns = m.event === 'start' ? m.columns : live?.columns
  if (!columns) throw new Error('the live stream did not begin with the drive so far')
  const before = m.event === 'start' ? [] : live!.seconds
  return {
    columns,
    seconds: m.rows.length || m.gone.length ? merged(before, m.gone, m.rows.flatMap(secondReader(columns))) : before,
    hits: m.hits ? m.hits.map((h) => ({ s: h.s, lat: h.lat, lon: h.lon, peakG: h.peak_g, kph: h.kph })) : live?.hits ?? [],
    behindS: m.behind_s, quietS: m.quiet_s, withheld: m.withheld, watching: m.watching, heardAt: now,
  }
}

function secondReader(columns: string[]): (r: Row) => Second[] {
  const read = readings(columns)
  const [lat, lon, coolant, imu] = ['lat', 'lon', 'coolant_c', 'imu_samples'].map((c) => numbers(columns, c))
  return (r) => {
    const x = read(r)
    return x ? [{ ...x, lat: lat(r), lon: lon(r), coolantC: coolant(r), imuSamples: imu(r) }] : []
  }
}

function merged(before: Second[], gone: number[], rows: Second[]): Second[] {
  const at = new Map(before.map((x) => [x.s, x]))
  for (const s of gone) at.delete(s)
  for (const x of rows) at.set(x.s, x)
  return [...at.values()].sort((a, b) => a.s - b.s)
}

const hasFix = (x: Second): x is Second & Point => x.lat !== null && x.lon !== null

/** The seconds with a GPS fix: the route so far. */
export function route(seconds: Second[]): Point[] {
  return seconds.filter(hasFix)
}

/** The last `s` seconds of the drive, the newest one included. */
export function lastSeconds(seconds: Second[], s: number): Second[] {
  if (seconds.length === 0) return []
  const from = seconds[seconds.length - 1].s - s
  return seconds.slice(seconds.findIndex((x) => x.s >= from))
}

/** A reading that skips a second or two still stands; one older than this doesn't say what the car does now. */
export const FRESH_S = 5

/** The newest value of one reading, unless it is older than FRESH_S before the newest second. */
export function newest<T>(seconds: Second[], value: (x: Second) => T | null): T | null {
  const end = seconds[seconds.length - 1]?.s
  for (let i = seconds.length - 1; i >= 0 && end - seconds[i].s <= FRESH_S; i--) {
    const v = value(seconds[i])
    if (v !== null) return v
  }
  return null
}

const M_PER_DEG = 111_195

/** Metres from a to b, and the compass bearing (0 north, 90 east), on a flat map: fine over a few seconds' driving. */
function step(a: Point, b: Point): { m: number; bearing: number } {
  const north = (b.lat - a.lat) * M_PER_DEG
  const east = (b.lon - a.lon) * M_PER_DEG * Math.cos((a.lat * Math.PI) / 180)
  return { m: Math.hypot(north, east), bearing: ((Math.atan2(east, north) * 180) / Math.PI + 360) % 360 }
}

// drive-summary's rule for a drive's GPS distance (metrics.py: GPS_GAP_S, MOVING_KPH): a step
// counts when its fixes are close in time and the car moves, so a parked car's drifting fix adds nothing
const GAP_S = 5
const MOVING_KPH = 1

/** How far the route goes, in km. A stretch without fixes (or kept private) isn't counted. */
export function routeKm(points: Point[]): number {
  let m = 0
  for (let i = 1; i < points.length; i++) {
    const [a, b] = [points[i - 1], points[i]]
    if (b.s - a.s <= GAP_S && b.kph !== null && b.kph > MOVING_KPH) m += step(a, b).m
  }
  return m / 1000
}

/** A shorter move than this is as likely the fix drifting as the car turning. */
const HEADING_M = 8

/** Which way the car last drove (0 north, 90 east); null before it has gone anywhere. */
export function heading(points: Point[]): number | null {
  const last = points[points.length - 1]
  for (let i = points.length - 2; i >= 0; i--) {
    const move = step(points[i], last)
    if (move.m >= HEADING_M) return move.bearing
  }
  return null
}

/** The largest g of the drive so far, along and across together. */
export function peakG(seconds: Second[]): number | null {
  return seconds.reduce<number | null>((m, x) => {
    const g = totalG(x)
    return g === null || (m !== null && m >= g) ? m : g
  }, null)
}

/** Whether the dongle's data is in the newest seconds: its IMU, or anything the car said. */
export function dongleHeard(seconds: Second[]): boolean {
  return newest(seconds, (x) => (x.imuSamples || x.rpm !== null || x.throttlePct !== null || x.brakeOn !== null
    || x.coolantC !== null ? true : null)) !== null
}
