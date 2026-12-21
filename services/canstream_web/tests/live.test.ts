import { describe, expect, it } from 'vitest'

import { gearText } from '../src/components/LiveCards'
import {
  type Live, type LiveMessage, type Second, dongleHeard, eventReader, heading, lastSeconds, newest, peakG, received, route, routeKm,
} from '../src/lib/live'
import { liveName, names } from '../src/lib/sharing'
import type { Point } from '../src/lib/track'

const COLUMNS = ['s', 'lat', 'lon', 'speed_kph', 'rpm', 'coolant_c', 'imu_samples']
const row = (s: number, over: Partial<Record<string, number | null>> = {}) =>
  COLUMNS.map((c) => ({ s, lat: 10 + s / 10_000, lon: 20, speed_kph: 40, rpm: 1500, coolant_c: 80, imu_samples: 100, ...over })[c] ?? null)
const news = { rows: [], gone: [], behind_s: 4, quiet_s: 1, withheld: false, watching: [] }
type Start = Extract<LiveMessage, { event: 'start' }>
type Update = Extract<LiveMessage, { event: 'update' }>
const start = (over: Partial<Start> = {}): Start => ({ event: 'start', columns: COLUMNS, ...news, hits: [], ...over })
const update = (over: Partial<Update> = {}): Update => ({ event: 'update', ...news, ...over })
const text = (event: string, data: object) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`

const second = (s: number, over: Partial<Second> = {}): Second => ({
  s, lat: 10, lon: 20, kph: 50, rpm: null, throttlePct: null, brakeOn: null, gear: null, prndl: null, brakeKpa: null,
  lonG: null, latG: null, road: null, rough: null, coolantC: null, imuSamples: null, ...over,
})
const at = (s: number, lat: number, lon: number, kph: number | null = 50) => second(s, { lat, lon, kph }) as Second & Point

describe('reading the stream', () => {
  const sent = text('start', { columns: COLUMNS, ...news, watching: ['Zoë'] }) + text('update', news) + text('end', { reason: 'over' })

  it('gives the same messages wherever the text is cut', () => {
    const whole = eventReader()(sent)
    expect(whole.map((m) => m.event)).toEqual(['start', 'update', 'end'])
    for (let cut = 1; cut < sent.length; cut++) {
      const read = eventReader()
      expect([...read(sent.slice(0, cut)), ...read(sent.slice(cut))]).toEqual(whole)
    }
  })

  it('gives nothing for a message that was cut off', () => {
    expect(eventReader()('event: update\ndata: {"rows": [[1')).toEqual([])
  })

  it('passes over a kind of message it does not know', () => {
    expect(eventReader()(text('weather', { rain: true }) + text('end', { reason: 'over' }))).toEqual([{ event: 'end', reason: 'over' }])
  })
})

describe('the drive as sent so far', () => {
  const first = received(null, start({ rows: [row(0), row(1), row(2)], hits: [{ s: 1, lat: 10, lon: 20, peak_g: 0.5, kph: 40 }] }), 1000)

  it('holds the drive so far, with its hits and when it was heard', () => {
    expect(first.seconds.map((x) => x.s)).toEqual([0, 1, 2])
    expect(first.seconds[1]).toMatchObject({ kph: 40, rpm: 1500, coolantC: 80, imuSamples: 100 })
    expect(first.hits).toEqual([{ s: 1, lat: 10, lon: 20, peakG: 0.5, kph: 40 }])
    expect(first).toMatchObject({ behindS: 4, quietS: 1, heardAt: 1000 })
  })

  it('takes new, changed, late and withdrawn seconds, in drive order', () => {
    const next = received(first, update({ rows: [row(4), row(2, { rpm: 1800 }), row(3)], gone: [0] }), 2000)
    expect(next.seconds.map((x) => x.s)).toEqual([1, 2, 3, 4])
    expect(next.seconds[1].rpm).toBe(1800)
    expect(next.seconds[0]).toBe(first.seconds[1])  // unchanged: the same object, so the map redraws only the rest
  })

  it('keeps the same seconds and hits when an update brings none', () => {
    const next = received(first, update({ quiet_s: 9, watching: ['Sam K.'] }), 2000)
    expect(next.seconds).toBe(first.seconds)
    expect(next.hits).toBe(first.hits)
    expect(next).toMatchObject({ quietS: 9, watching: ['Sam K.'], heardAt: 2000 })
    expect(received(first, update({ hits: [] }), 2000).hits).toEqual([])
  })

  it('starts over on a new start, dropping what is no longer sent', () => {
    expect(received(first, start({ rows: [row(2)] }), 2000).seconds.map((x) => x.s)).toEqual([2])
    expect(received(first, start(), 2000)).toMatchObject({ seconds: [], hits: [] })
  })

  it('refuses an update before any start', () => {
    expect(() => received(null, update(), 0)).toThrow(/did not begin/)
  })

  it('keeps a second without a GPS fix among the readings, off the route', () => {
    const live: Live = received(null, start({ rows: [row(0), row(1, { lat: null, lon: null })] }), 0)
    expect(live.seconds).toHaveLength(2)
    expect(live.seconds[1].kph).toBe(40)
    expect(route(live.seconds).map((x) => x.s)).toEqual([0])
  })
})

describe('what the live page works out', () => {
  it('cuts the last minutes at the newest second, gaps or not', () => {
    const drive = [0, 50, 100, 130, 200].map((s) => second(s))
    expect(lastSeconds(drive, 120).map((x) => x.s)).toEqual([100, 130, 200])
    expect(lastSeconds([], 120)).toEqual([])
  })

  it('reads the newest value, but not one from more than 5 s before', () => {
    expect(newest([second(0, { rpm: 900 }), second(5)], (x) => x.rpm)).toBe(900)
    expect(newest([second(0, { rpm: 900 }), second(6)], (x) => x.rpm)).toBeNull()
    expect(newest([], (x) => x.rpm)).toBeNull()
    expect(newest([second(0, { rpm: 0 })], (x) => x.rpm)).toBe(0)
  })

  it('measures the route without parked drift or stretches without fixes', () => {
    const step = 0.001  // 111.2 m of latitude
    expect(routeKm([at(0, 10, 20), at(1, 10 + step, 20), at(2, 10 + 2 * step, 20)])).toBeCloseTo(0.222, 3)
    expect(routeKm([at(0, 10, 20), at(9, 10 + step, 20)])).toBe(0)       // a gap
    expect(routeKm([at(0, 10, 20), at(1, 10 + step, 20, 0)])).toBe(0)    // standing still
    expect(routeKm([])).toBe(0)
  })

  it('points the car the way it last drove, and keeps that while it stands', () => {
    expect(heading([at(0, 10, 20), at(1, 10.001, 20)])).toBeCloseTo(0, 5)
    expect(heading([at(0, 10, 20), at(1, 10, 20.001)])).toBeCloseTo(90, 5)
    expect(heading([at(0, 10, 20), at(1, 10, 19.999)])).toBeCloseTo(270, 5)
    // two metres of drift at the end of a drive east don't turn it round
    expect(heading([at(0, 10, 20), at(1, 10, 20.001), at(2, 10.00002, 20.001)])).toBeCloseTo(90, -1)
    expect(heading([at(0, 10, 20), at(1, 10.00001, 20)])).toBeNull()
  })

  it('finds the peak g, along and across together', () => {
    expect(peakG([second(0, { lonG: 0.3, latG: 0.4 }), second(1, { latG: -0.2 })])).toBeCloseTo(0.5)
    expect(peakG([second(0)])).toBeNull()
  })

  it('says whether the dongle is heard: a phone alone gives only speed and position', () => {
    expect(dongleHeard([second(0, { rpm: 900 }), second(1)])).toBe(true)
    expect(dongleHeard([second(0, { rpm: 900 }), second(9)])).toBe(false)
    expect(dongleHeard([second(0, { imuSamples: 0 })])).toBe(false)
    expect(dongleHeard([second(0, { imuSamples: 100 })])).toBe(true)
  })

  it('writes the gear as the car shows it', () => {
    expect(gearText({ prndl: 'D', gear: 3 })).toBe('D3')
    expect(gearText({ prndl: 'P', gear: 1 })).toBe('P')
    expect(gearText({ prndl: null, gear: 4 })).toBe('4')
    expect(gearText({ prndl: 'D', gear: null })).toBe('D')
    expect(gearText({ prndl: null, gear: 0 })).toBeNull()
    expect(gearText({ prndl: null, gear: null })).toBeNull()
  })

  it('names the drive and who is watching', () => {
    const owner = { id: 2, name: 'Sam K.', email: null }
    expect(liveName({ owner: null, vehicle_name: 'Test car' })).toBe('Your Test car')
    expect(liveName({ owner: null, vehicle_name: null })).toBe('Your drive')
    expect(liveName({ owner, vehicle_name: 'Roadster' })).toBe("Sam K.'s Roadster")
    expect(liveName({ owner, vehicle_name: null })).toBe("Sam K.'s drive")
    expect(names(['Sam K.'])).toBe('Sam K.')
    expect(names(['Sam K.', 'Kim', 'Lee'])).toBe('Sam K., Kim and Lee')
  })
})
