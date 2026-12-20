import { describe, expect, it } from 'vitest'

import { stateLabel } from '../src/lib/format'
import { momentColor, momentDetail, moments } from '../src/lib/moments'
import { type SummaryResponse, lines, parseSummary, roadShares, roadText, tiles } from '../src/lib/summary'
import { type Point, band, brakeText, gScale, has, legend, parseTrack, pointAt, runs } from '../src/lib/track'
import * as U from '../src/lib/units'

const pt = (s: number, over: Partial<Point> = {}): Point => ({
  s, lat: 10 + s / 1000, lon: 20, kph: 50, rpm: null, throttlePct: null, brakeOn: null, gear: null, prndl: null,
  brakeKpa: null, lonG: null, latG: null, road: null, rough: null, ...over,
})

describe('units', () => {
  it('shows distances, speeds and temperatures as the app does', () => {
    expect(U.distance(1.609344, 'imperial')).toBe('1.00 mi')
    expect(U.distance(2.5, 'metric')).toBe('2.50 km')
    expect(U.speed(100, 'imperial')).toBe('62.1 mph')
    expect(U.speed(100, 'metric')).toBe('100.0 km/h')
    expect(U.temperature(90, 'imperial')).toBe('194 °F')
    expect(U.pressure(100, 'imperial')).toBe('14.5 psi')
  })

  it('writes durations like the app: seconds, minutes and seconds, hours and minutes', () => {
    expect(U.duration(42)).toBe('42s')
    expect(U.duration(581)).toBe('9m41s')
    expect(U.duration(3900)).toBe('1h05m')
    expect(U.duration(59.6)).toBe('1m00s')
  })

  it('writes a road scale as typed', () => {
    expect(U.scaleText(2.4)).toBe('2.4')
    expect(U.scaleText(1.125)).toBe('1.125')
    expect(U.scaleText(1)).toBe('1')
  })
})

describe('track', () => {
  it('says what the brake was doing as the app does: pressure when known, else the switch', () => {
    expect(brakeText(pt(0, { brakeKpa: 8 }), 'imperial')).toBe('brake off')
    expect(brakeText(pt(0, { brakeKpa: 100 }), 'imperial')).toBe('braking 14.5 psi (medium)')
    expect(brakeText(pt(0, { brakeKpa: 100 }), 'metric')).toBe('braking 100 kPa (medium)')
    expect(brakeText(pt(0, { brakeOn: true }), 'imperial')).toBe('braking')
    expect(brakeText(pt(0, { brakeOn: false }), 'imperial')).toBe('brake off')
    expect(brakeText(pt(0), 'imperial')).toBeNull()
  })

  it('reads rows by column name and drops rows without a fix', () => {
    const t = parseTrack({
      source_session: 'x',
      columns: ['s', 'lat', 'lon', 'speed_kph', 'road', 'brake_on', 'prndl'],
      rows: [[0, 10, 20, 30, 2, true, 'D'], [1, null, 20, 31, 3, false, 'D'], [2, 10.1, 20.1, null, 9, null, null]],
    } as never)
    expect(t).toHaveLength(2)
    expect(t[0]).toMatchObject({ s: 0, kph: 30, road: 2, brakeOn: true, prndl: 'D', rpm: null })
    // a level outside 1-5 is no level at all
    expect(t[1]).toMatchObject({ s: 2, kph: null, road: null, brakeOn: null })
  })

  it('ends a run on the next band\'s first point, so the line has no gap', () => {
    const r = runs([pt(0, { kph: 20 }), pt(1, { kph: 20 }), pt(2, { kph: 80 }), pt(3, { kph: 80 })], 'speed', 'metric')
    expect(r.map((x) => [x.band.label, x.points.map((p) => p.s)])).toEqual([['<30', [0, 1, 2]], ['60–90', [2, 3]]])
  })

  it('breaks the line where fixes are more than five seconds apart', () => {
    const r = runs([pt(0), pt(1), pt(7), pt(8)], 'speed', 'imperial')
    expect(r.map((x) => x.points.map((p) => p.s))).toEqual([[0, 1], [7, 8]])
  })

  it('keeps one run across calls: bands compare by what they show, not by object', () => {
    const points = [pt(0), pt(1), pt(2), pt(3)]
    expect(runs(points, 'speed', 'imperial')).toHaveLength(1)
    expect(runs(points, 'speed', 'metric')).toHaveLength(1)
  })

  it('colours a point with no value grey instead of dropping it', () => {
    const r = runs([pt(0, { road: 1 }), pt(1, { road: 1 }), pt(2), pt(3)], 'road', 'metric')
    expect(r.map((x) => x.band.label)).toEqual(['Smooth', 'no value'])
  })

  it('offers g-force only when it can tell left from right', () => {
    expect(has('gforce', [pt(0, { lonG: 0.3 })])).toBe(false)
    expect(has('gforce', [pt(0, { lonG: 0.3, latG: 0.1 })])).toBe(true)
    expect(band('gforce', pt(0, { lonG: 0.3, latG: 0.4 }), 'metric')?.label).toBe('0.35+')
  })

  it('lists only the gears the drive used, in order', () => {
    const l = legend('gear', 'metric', [pt(0, { prndl: 'D', gear: 3 }), pt(1, { prndl: 'P' }), pt(2, { prndl: 'D', gear: 1 })])
    expect(l.map((b) => b.label)).toEqual(['P', '1', '3'])
  })

  it('finds the nearest point to a time, the earlier one on a tie', () => {
    const points = [pt(0), pt(2), pt(4)]
    expect(pointAt(points, 2.9)?.s).toBe(2)
    expect(pointAt(points, 3)?.s).toBe(2)
    expect(pointAt(points, 99)?.s).toBe(4)
    expect(pointAt([], 1)).toBeNull()
  })

  it('scales the g-g plot to the next quarter, at least half a g', () => {
    expect(gScale([pt(0, { lonG: 0.1, latG: 0.1 })])).toBe(0.5)
    expect(gScale([pt(0, { lonG: -0.62, latG: 0.1 })])).toBe(0.75)
    expect(gScale([pt(0, { lonG: 0.75, latG: 0 })])).toBe(0.75)
  })
})

// The summary as drive-summary writes it (metrics.py): corner and braking times are ISO; the
// route's s counts from metrics.started_at, the drive's first vehicle_state row.
const summary = (metrics: Record<string, unknown>): SummaryResponse =>
  ({ version: 9, frames_used: 100, frames_received: 100, metrics } as SummaryResponse)

describe('summary', () => {
  const full = summary({
    started_at: '2026-12-01T18:00:00Z',
    duration_s: 413, moving_s: 380, stops: 1,
    distance_km: { gps: 4.2, can: 4.1 },
    speed_kph: { avg_moving: 40, max_can: 72, max_gps: 70 },
    events: { hard_braking: 1, hard_acceleration: 0, sharp_cornering: 2 },
    peaks_g: { braking: -0.55, acceleration: 0.2, lateral: 0.4, lateral_right: 0.4, lateral_left: 0.35 },
    corners: [
      { start: '2026-12-01T18:02:30Z', direction: 'left', peak_lat_g: 0.35, duration_s: 6, entry_speed_kph: 40,
        apex_speed_kph: 30, exit_speed_kph: 38, heading_change_deg: -90, lat: 10.1, lon: 20.1 },
      { start: '2026-12-01T18:01:00Z', direction: 'right', peak_lat_g: 0.4, duration_s: 5, heading_change_deg: 90 },
      { start: 'bad', peak_lat_g: 0.3 }, // no duration: dropped, as the app does
    ],
    braking_events: [{ start: '2026-12-01T18:01:55Z', peak_lon_g: -0.55, duration_s: 3, entry_speed_kph: 60, exit_speed_kph: 0 }],
    road: { axis: 'z', scale: 2.4, rated_km: 2, km_by_level: { 1: 1, 2: 0.5, 5: 0.5 },
      hits: [{ s: 40, lat: 10.04, lon: 20, peak_g: 1.17, kph: 50 }, { lat: 1 }] },
    quality: { completeness_pct: 100 },
  })

  it('puts corners and stops on the route\'s clock', () => {
    const d = parseSummary(full)
    expect(d.corners.map((c) => c.s)).toEqual([150, 60])
    expect(d.braking[0]).toMatchObject({ s: 115, peakG: 0.55 })
    expect(d.road?.hits).toHaveLength(1)
    expect(d.road?.kmByLevel).toEqual([1, 0.5, 0, 0, 0.5])
  })

  it('leaves times out when the summary has no start', () => {
    const d = parseSummary(summary({ corners: [{ start: '2026-12-01T18:02:30Z', peak_lat_g: 0.3, duration_s: 4 }] }))
    expect(d.corners[0].s).toBeNull()
  })

  it('reads an old or empty summary without failing', () => {
    const d = parseSummary(summary({}))
    expect(d.road).toBeNull()
    expect(d.corners).toEqual([])
    expect(tiles(d, 'metric').every((t) => t.value === '–')).toBe(true)
    expect(lines(d, 'metric')).toEqual([['Data', '100 of 100 frames']])
  })

  it('writes the road as shares of the rated distance, or says why it is not rated', () => {
    const d = parseSummary(full)
    expect(roadShares([1, 0.5, 0, 0, 0.5], 2)).toEqual([50, 25, 0, 0, 25])
    expect(roadText(d.road!, 'metric')).toBe('2.00 km rated: 50% Smooth, 25% Good, 0% Fair, 0% Rough, 25% Very rough')
    expect(roadText({ ...d.road!, axis: null }, 'metric')).toBe('not rated: no IMU data')
    expect(roadText({ ...d.road!, ratedKm: 0 }, 'imperial')).toBe('not rated: rated from 18.6 mph up')
  })

  it('lists the details in the app\'s order', () => {
    expect(lines(parseSummary(full), 'metric').map(([k]) => k)).toEqual(['Distance', 'Time', 'Speed', 'Counts',
      'Hard events', 'Corners', 'Road', 'Road hits', 'Road scale', 'Peaks', 'Data'])
    expect(Object.fromEntries(lines(parseSummary(full), 'metric'))).toMatchObject({
      Corners: '1 right, 1 left', 'Road hits': '1', 'Road scale': '×2.4 for this car',
    })
  })

  it('shows the braking peak as a positive g, as the braking moments are', () => {
    // drive-summary stores the lowest longitudinal g: negative under braking
    expect(parseSummary(full).peakBrakingG).toBe(0.55)
    expect(Object.fromEntries(lines(parseSummary(full), 'metric')).Peaks)
      .toBe('braking 0.55 g, accel 0.20 g, cornering right 0.40 g, left 0.35 g')
    // a drive that never slowed: its lowest longitudinal g is above zero
    const peaks = { ...(full.metrics.peaks_g as object), braking: 0.02 }
    expect(parseSummary({ ...full, metrics: { ...full.metrics, peaks_g: peaks } }).peakBrakingG).toBe(0)
  })
})

describe('moments', () => {
  it('orders hits, corners and stops by drive time, untimed last', () => {
    const d = parseSummary(full())
    const m = moments(d)
    expect(m.map((x) => [x.kind, x.s])).toEqual([['hit', 40], ['corner', 60], ['braking', 115], ['corner', null]])
    expect(momentColor(m[1])).toBe('#F0883E') // right
  })

  it('words a stop as from and to', () => {
    const d = parseSummary(summary({ started_at: '2026-12-01T18:00:00Z', braking_events: [
      { start: '2026-12-01T18:01:55Z', peak_lon_g: -0.55, duration_s: 3, entry_speed_kph: 60, exit_speed_kph: 0 }] }))
    expect(momentDetail(moments(d)[0], 'metric')).toBe('0.55 g · from 60.0 km/h · to 0.0 km/h')
  })

  function full(): SummaryResponse {
    return summary({
      started_at: '2026-12-01T18:00:00Z',
      corners: [{ start: '2026-12-01T18:01:00Z', direction: 'right', peak_lat_g: 0.4, duration_s: 5 },
        { peak_lat_g: 0.3, duration_s: 4, direction: 'left' }],
      braking_events: [{ start: '2026-12-01T18:01:55Z', peak_lon_g: -0.55, duration_s: 3 }],
      road: { axis: 'z', scale: 1, rated_km: 1, km_by_level: {}, hits: [{ s: 40, peak_g: 1.2 }] },
    })
  }
})

describe('drive state', () => {
  it('says nothing arrived rather than 0%', () => {
    expect(stateLabel('incomplete', 0).text).toBe('Nothing arrived')
    expect(stateLabel('incomplete', 97.4).text).toBe('97% arrived')
    expect(stateLabel('open', null)).toEqual({ text: 'Recording', tone: 'live' })
  })
})
