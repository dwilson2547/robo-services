// A drive's summary as the registry serves it (GET /sessions/{id}/summary: drive-summary's
// metrics), read leniently like the app's DriveSummary.kt: a metric the vehicle can't provide is
// null and its line is left out. The lines and tiles match the app's, so both show the same drive
// the same way.

import { ROAD_BANDS } from './track'
import * as U from './units'

export interface SummaryResponse {
  source_session: string
  version: number
  frames_used: number
  frames_received: number
  metrics: Record<string, unknown>
  computed_at: string
}

export interface Corner {
  /** Seconds into the drive, from the corner's start; null when the summary has no start time. */
  s: number | null
  direction: 'left' | 'right' | null
  peakG: number
  durationS: number
  entryKph: number | null
  apexKph: number | null
  exitKph: number | null
  headingChangeDeg: number | null
  lat: number | null
  lon: number | null
}

export interface Braking {
  s: number | null
  /** The hardest deceleration, as a positive g. */
  peakG: number
  durationS: number
  entryKph: number | null
  exitKph: number | null
  lat: number | null
  lon: number | null
}

export interface Hit {
  s: number
  lat: number | null
  lon: number | null
  peakG: number
  kph: number | null
}

export interface Road {
  /** null: the drive has no IMU to rate it by. */
  axis: string | null
  scale: number
  ratedKm: number
  /** km rated at each level, 1 to 5. */
  kmByLevel: number[]
  hits: Hit[]
}

export interface Lag {
  p50: number
  p95: number
  max: number
}

export interface DriveSummary {
  version: number
  framesUsed: number
  framesReceived: number
  startedAt: string | null
  durationS: number | null
  movingS: number | null
  stops: number | null
  gpsKm: number | null
  canKm: number | null
  odometerKm: number | null
  avgMovingKph: number | null
  maxKph: number | null
  maxRpm: number | null
  selectorS: Record<string, number>
  gearsS: Record<string, number>
  shifts: number | null
  brakeApplications: number | null
  hardBraking: number | null
  hardAcceleration: number | null
  sharpCornering: number | null
  /** the hardest braking as a positive g, like the cornering peaks and the braking moments */
  peakBrakingG: number | null
  peakAccelerationG: number | null
  peakLateralG: number | null
  peakRightG: number | null
  peakLeftG: number | null
  corners: Corner[]
  braking: Braking[]
  road: Road | null
  coolantStartC: number | null
  coolantMaxC: number | null
  coolantEndC: number | null
  completenessPct: number | null
  uploadLag: Lag | null
  pipelineLag: Lag | null
  summaryAfterEndS: number | null
}

/** road.py rates seconds at 30 km/h and up. */
export const RATED_FROM_KPH = 30

type Obj = Record<string, unknown>
const obj = (v: unknown): Obj | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : null)
const num = (o: Obj | null, k: string): number | null =>
  o && typeof o[k] === 'number' && Number.isFinite(o[k]) ? (o[k] as number) : null
const int = (o: Obj | null, k: string): number | null => {
  const v = num(o, k)
  return v === null ? null : Math.trunc(v)
}
const str = (o: Obj | null, k: string): string | null => (o && typeof o[k] === 'string' && o[k] ? (o[k] as string) : null)
const arr = (o: Obj | null, k: string): Obj[] =>
  o && Array.isArray(o[k]) ? (o[k] as unknown[]).map(obj).filter((x): x is Obj => x !== null) : []

function numbers(o: Obj | null): Record<string, number> {
  const out: Record<string, number> = {}
  if (o) for (const k of Object.keys(o)) {
    const v = num(o, k)
    if (v !== null) out[k] = v
  }
  return out
}

function lag(o: Obj | null): Lag | null {
  const p50 = num(o, 'p50')
  const p95 = num(o, 'p95')
  const max = num(o, 'max')
  return p50 === null || p95 === null || max === null ? null : { p50, p95, max }
}

/** Seconds from the drive's first row to an ISO time in it; null if either is missing. */
function secondsInto(startedAt: string | null, iso: string | null): number | null {
  if (!startedAt || !iso) return null
  const d = (Date.parse(iso) - Date.parse(startedAt)) / 1000
  return Number.isFinite(d) ? Math.round(d * 10) / 10 : null
}

/** Braking from the lowest longitudinal g; 0 when the car never slowed. */
function braking(lowestG: number | null): number | null {
  return lowestG === null ? null : Math.max(0, -lowestG)
}

export function parseSummary(r: SummaryResponse): DriveSummary {
  const m = obj(r.metrics) ?? {}
  const dist = obj(m.distance_km)
  const speed = obj(m.speed_kph)
  const events = obj(m.events)
  const peaks = obj(m.peaks_g)
  const coolant = obj(obj(m.temperatures_c)?.coolant)
  const processing = obj(m.processing)
  const startedAt = str(m, 'started_at')
  const road = obj(m.road)
  const levels = obj(road?.km_by_level)
  return {
    version: r.version,
    framesUsed: r.frames_used,
    framesReceived: r.frames_received,
    startedAt,
    durationS: num(m, 'duration_s'),
    movingS: num(m, 'moving_s'),
    stops: int(m, 'stops'),
    gpsKm: num(dist, 'gps'),
    canKm: num(dist, 'can'),
    odometerKm: num(dist, 'odometer'),
    avgMovingKph: num(speed, 'avg_moving'),
    maxKph: num(speed, 'max_can') ?? num(speed, 'max_gps'),
    maxRpm: num(obj(m.engine), 'max_rpm'),
    selectorS: numbers(obj(m.selector_s)),
    gearsS: numbers(obj(m.gears_s)),
    shifts: int(m, 'shifts'),
    brakeApplications: int(obj(m.brakes), 'applications'),
    hardBraking: int(events, 'hard_braking'),
    hardAcceleration: int(events, 'hard_acceleration'),
    sharpCornering: int(events, 'sharp_cornering'),
    // drive-summary stores the lowest longitudinal g, which is negative under braking
    peakBrakingG: braking(num(peaks, 'braking')),
    peakAccelerationG: num(peaks, 'acceleration'),
    peakLateralG: num(peaks, 'lateral'),
    peakRightG: num(peaks, 'lateral_right'),
    peakLeftG: num(peaks, 'lateral_left'),
    corners: arr(m, 'corners').flatMap((c) => {
      const peakG = num(c, 'peak_lat_g')
      const durationS = num(c, 'duration_s')
      if (peakG === null || durationS === null) return []
      const dir = str(c, 'direction')
      return [{
        s: secondsInto(startedAt, str(c, 'start')),
        direction: dir === 'left' || dir === 'right' ? dir : null,
        peakG, durationS,
        entryKph: num(c, 'entry_speed_kph'), apexKph: num(c, 'apex_speed_kph'), exitKph: num(c, 'exit_speed_kph'),
        headingChangeDeg: num(c, 'heading_change_deg'), lat: num(c, 'lat'), lon: num(c, 'lon'),
      }]
    }),
    braking: arr(m, 'braking_events').flatMap((b) => {
      const peak = num(b, 'peak_lon_g')
      const durationS = num(b, 'duration_s')
      if (peak === null || durationS === null) return []
      return [{
        s: secondsInto(startedAt, str(b, 'start')), peakG: Math.abs(peak), durationS,
        entryKph: num(b, 'entry_speed_kph'), exitKph: num(b, 'exit_speed_kph'), lat: num(b, 'lat'), lon: num(b, 'lon'),
      }]
    }),
    road: road
      ? {
          axis: str(road, 'axis'),
          scale: num(road, 'scale') ?? 1,
          ratedKm: num(road, 'rated_km') ?? 0,
          kmByLevel: ROAD_BANDS.map((_, i) => num(levels, String(i + 1)) ?? 0),
          hits: arr(road, 'hits').flatMap((h) => {
            const s = num(h, 's')
            const peakG = num(h, 'peak_g')
            return s === null || peakG === null ? [] : [{ s, lat: num(h, 'lat'), lon: num(h, 'lon'), peakG, kph: num(h, 'kph') }]
          }),
        }
      : null,
    coolantStartC: num(coolant, 'start'),
    coolantMaxC: num(coolant, 'max'),
    coolantEndC: num(coolant, 'end'),
    completenessPct: num(obj(m.quality), 'completeness_pct'),
    uploadLag: lag(obj(processing?.upload_lag_s)),
    pipelineLag: lag(obj(processing?.pipeline_lag_s)),
    summaryAfterEndS: num(processing, 'summary_after_end_s'),
  }
}

/** Each level's share of the rated distance, in percent (0 with nothing rated). */
export function roadShares(kmByLevel: number[], ratedKm: number): number[] {
  return kmByLevel.map((km) => (ratedKm > 0 ? (100 * km) / ratedKm : 0))
}

/** "4.8 mi rated: 22% Smooth, ...", or why nothing was rated. */
export function roadText(r: Road, u: U.Units): string {
  if (r.axis === null) return 'not rated: no IMU data'
  if (r.ratedKm <= 0) return `not rated: rated from ${U.speed(RATED_FROM_KPH, u)} up`
  const shares = roadShares(r.kmByLevel, r.ratedKm)
  return `${U.distance(r.ratedKm, u)} rated: ` + ROAD_BANDS.map((b, i) => `${Math.round(shares[i])}% ${b.label}`).join(', ')
}

/** The headline numbers as tiles; "–" where the vehicle can't say (DriveSummary.tiles). */
export function tiles(d: DriveSummary, u: U.Units): { value: string; label: string }[] {
  const dash = (v: string | null) => v ?? '–'
  return [
    { value: dash(d.gpsKm === null ? null : U.distance(d.gpsKm, u)), label: 'distance' },
    { value: dash(d.movingS === null ? null : U.duration(d.movingS)), label: 'moving' },
    { value: dash(d.avgMovingKph === null ? null : U.speed(d.avgMovingKph, u)), label: 'avg speed' },
    { value: dash(d.maxKph === null ? null : U.speed(d.maxKph, u)), label: 'top speed' },
    { value: dash(d.stops === null ? null : String(d.stops)), label: 'stops' },
    { value: dash(d.brakeApplications === null ? null : String(d.brakeApplications)), label: 'brake applications' },
  ]
}

const SELECTOR_ORDER = ['P', 'R', 'N', 'D', 'L']

function lagText(l: Lag): string {
  const secs = (x: number) => (x < 60 ? `${x.toFixed(1)} s` : U.duration(x))
  return `median ${secs(l.p50)}, 95% ${secs(l.p95)}, max ${secs(l.max)}`
}

/** Label / value lines for Details, in display order; missing metrics are left out (DriveSummary.lines). */
export function lines(d: DriveSummary, u: U.Units): [string, string][] {
  const out: [string, string][] = []
  if (d.gpsKm !== null) {
    const beside = [d.canKm === null ? null : `CAN ${U.distance(d.canKm, u)}`,
      d.odometerKm === null ? null : `odometer ${U.distance(d.odometerKm, u)}`].filter(Boolean)
    out.push(['Distance', U.distance(d.gpsKm, u) + (beside.length ? ` (${beside.join(', ')})` : '')])
  }
  if (d.durationS !== null) {
    out.push(['Time', U.duration(d.durationS) + (d.movingS === null ? '' : `, moving ${U.duration(d.movingS)}`)])
  }
  if (d.avgMovingKph !== null || d.maxKph !== null) {
    out.push(['Speed', [d.avgMovingKph === null ? null : `avg ${U.speed(d.avgMovingKph, u)} moving`,
      d.maxKph === null ? null : `max ${U.speed(d.maxKph, u)}`].filter(Boolean).join(', ')])
  }
  const counts = [d.stops === null ? null : `${d.stops} stops`,
    d.brakeApplications === null ? null : `${d.brakeApplications} brake applications`,
    d.shifts === null ? null : `${d.shifts} shifts`].filter(Boolean)
  if (counts.length) out.push(['Counts', counts.join(', ')])
  const selector = SELECTOR_ORDER.filter((k) => k in d.selectorS)
  if (selector.length) out.push(['Selector', selector.map((k) => `${k} ${U.duration(d.selectorS[k])}`).join(', ')])
  const gears = Object.keys(d.gearsS).sort((a, b) => (Number(a) || 99) - (Number(b) || 99))
  if (gears.length) out.push(['Gears', gears.map((k) => `${k}: ${U.duration(d.gearsS[k])}`).join(', ')])
  if (d.hardBraking !== null) {
    out.push(['Hard events', `braking ${d.hardBraking}, accel ${d.hardAcceleration ?? 0}, cornering ${d.sharpCornering ?? 0}`])
  }
  if (d.corners.length) {
    const right = d.corners.filter((c) => c.direction === 'right').length
    const left = d.corners.filter((c) => c.direction === 'left').length
    out.push(['Corners', right + left === d.corners.length ? `${right} right, ${left} left`
      : right + left > 0 ? `${d.corners.length} corners (${right} right, ${left} left)` : `${d.corners.length} corners`])
  }
  if (d.road) {
    out.push(['Road', roadText(d.road, u)])
    if (d.road.axis !== null) out.push(['Road hits', String(d.road.hits.length)])
    if (d.road.scale !== 1) out.push(['Road scale', `×${U.scaleText(d.road.scale)} for this car`])
  }
  const peaks = [d.peakBrakingG === null ? null : `braking ${U.g(d.peakBrakingG)}`,
    d.peakAccelerationG === null ? null : `accel ${U.g(d.peakAccelerationG)}`,
    d.peakRightG !== null && d.peakLeftG !== null
      ? `cornering right ${U.g(d.peakRightG)}, left ${U.g(d.peakLeftG)}`
      : d.peakLateralG === null ? null : `cornering ${U.g(d.peakLateralG)}`].filter(Boolean)
  if (peaks.length) out.push(['Peaks', peaks.join(', ')])
  if (d.maxRpm !== null) out.push(['Engine', `max ${Math.round(d.maxRpm)} rpm`])
  if (d.coolantStartC !== null && d.coolantEndC !== null) {
    out.push(['Coolant', `${U.temperatureValue(d.coolantStartC, u)} → ${U.temperature(d.coolantEndC, u)}` +
      (d.coolantMaxC === null ? '' : ` (max ${U.temperatureValue(d.coolantMaxC, u)})`)])
  }
  out.push(['Data', `${d.framesUsed} of ${d.framesReceived} frames` +
    (d.completenessPct === null ? '' : `, ${d.completenessPct.toFixed(1)}% complete`)])
  if (d.uploadLag) out.push(['Upload lag', lagText(d.uploadLag)])
  if (d.pipelineLag) out.push(['Processing lag', lagText(d.pipelineLag)])
  if (d.summaryAfterEndS !== null) out.push(['Summary ready', `${U.duration(d.summaryAfterEndS)} after the drive ended`])
  return out
}
