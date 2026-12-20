// The drive's moments for the Moments table and the map's markers: road hits, corners and hard
// stops from the summary, in drive order. Times are seconds into the drive on the same clock as the
// route (both count from the drive's first vehicle_state row).

import type { Braking, Corner, DriveSummary, Hit } from './summary'
import * as U from './units'
import type { Units } from './units'

export type Moment =
  | { kind: 'hit'; s: number; lat: number | null; lon: number | null; hit: Hit }
  | { kind: 'corner'; s: number | null; lat: number | null; lon: number | null; corner: Corner }
  | { kind: 'braking'; s: number | null; lat: number | null; lon: number | null; braking: Braking }

export type MomentKind = Moment['kind']

export const CORNER_COLORS = { right: '#F0883E', left: '#BC8CFF', unknown: '#D29922' } as const
/** Dark with a light ring, so a hit reads apart from the corners and the route's colours (HitOverlay). */
export const HIT_COLOR = '#0D1117'
export const BRAKING_COLOR = '#FF7B72'

export function moments(d: DriveSummary): Moment[] {
  const out: Moment[] = [
    ...(d.road?.hits ?? []).map((hit): Moment => ({ kind: 'hit', s: hit.s, lat: hit.lat, lon: hit.lon, hit })),
    ...d.corners.map((corner): Moment => ({ kind: 'corner', s: corner.s, lat: corner.lat, lon: corner.lon, corner })),
    ...d.braking.map((braking): Moment => ({ kind: 'braking', s: braking.s, lat: braking.lat, lon: braking.lon, braking })),
  ]
  // untimed moments (a summary without start times) go last, in their own order
  return out.sort((a, b) => (a.s ?? Infinity) - (b.s ?? Infinity))
}

export function momentColor(m: Moment): string {
  if (m.kind === 'hit') return HIT_COLOR
  if (m.kind === 'braking') return BRAKING_COLOR
  return CORNER_COLORS[m.corner.direction ?? 'unknown']
}

export function momentTitle(m: Moment): string {
  switch (m.kind) {
    case 'hit': return 'Road hit'
    case 'braking': return 'Hard braking'
    case 'corner': {
      const c = m.corner
      const turn = c.headingChangeDeg === null ? '' : ` ${Math.round(Math.abs(c.headingChangeDeg))}°`
      return c.direction ? `Corner ${c.direction}${turn}` : `Corner${turn}`
    }
  }
}

/** The moment's numbers: "1.21 g · 31.1 mph", "0.38 g · 34 mph in · 21 mph apex · 33 mph out". */
export function momentDetail(m: Moment, u: Units): string {
  const sp = (kph: number | null, what: string) => (kph === null ? null : `${U.speed(kph, u)} ${what}`.trim())
  const parts = m.kind === 'hit'
    ? [U.g(m.hit.peakG), sp(m.hit.kph, '')]
    : m.kind === 'corner'
      ? [U.g(m.corner.peakG), sp(m.corner.entryKph, 'in'), sp(m.corner.apexKph, 'apex'), sp(m.corner.exitKph, 'out')]
      : [U.g(m.braking.peakG), m.braking.entryKph === null ? null : `from ${U.speed(m.braking.entryKph, u)}`,
          m.braking.exitKph === null ? null : `to ${U.speed(m.braking.exitKph, u)}`]
  return parts.filter(Boolean).join(' · ')
}
