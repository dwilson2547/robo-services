import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { formatFilter, hexId, parseFilter } from '../src/lib/canFilter'
import { fitToBox, outlineLines, pointOf } from '../src/lib/outline'
import * as RS from '../src/lib/roadScale'

describe('CAN filter, as the app takes it (CanFilter.kt)', () => {
  it('reads hex with or without 0x, split by commas, spaces or new lines; sorted, duplicates dropped', () => {
    expect(parseFilter('0x3e9, c9\n1E5\tc9  0XC9')).toEqual({ ids: [0xc9, 0x1e5, 0x3e9] })
    expect(parseFilter('')).toEqual({ ids: [] })
    expect(parseFilter(' , ')).toEqual({ ids: [] })
  })

  it('refuses what the dongle could not take', () => {
    expect(parseFilter('c9 zz').error).toBe('"zz" isn\'t a hex CAN id')
    expect(parseFilter('0x').error).toBe('"0x" isn\'t a hex CAN id')
    expect(parseFilter('1FFFFFFF').ids).toEqual([0x1fffffff])
    expect(parseFilter('20000000').error).toBe('20000000 is above 1FFFFFFF, the largest CAN id')
    const many = (n: number) => Array.from({ length: n }, (_, i) => (0x100 + i).toString(16)).join(' ')
    expect(parseFilter(many(64)).ids).toHaveLength(64)
    expect(parseFilter(many(65)).error).toBe('65 ids: the dongle takes at most 64')
    // a repeat isn't a 65th id
    expect(parseFilter(`${many(64)} 100`).ids).toHaveLength(64)
  })

  it('writes ids the way the app does, so the text round-trips', () => {
    expect(formatFilter([0xc9, 0x3e9])).toBe('C9, 3E9')
    expect(parseFilter(formatFilter([0xc9, 0x18fef100])).ids).toEqual([0xc9, 0x18fef100])
    expect(hexId(0xc9)).toBe('0x0C9')
    expect(hexId(0x18fef100)).toBe('0x18FEF100')
  })
})

describe('road scale', () => {
  const tz = process.env.TZ
  beforeEach(() => {
    process.env.TZ = 'UTC'
  })
  afterEach(() => {
    process.env.TZ = tz
    vi.useRealTimers()
  })

  it('takes a factor from 0.2 to 5, to three places, with or without the ×', () => {
    expect(RS.parseFactor('2.4')).toEqual({ value: 2.4 })
    expect(RS.parseFactor('×1.1256')).toEqual({ value: 1.126 })
    expect(RS.parseFactor('0.2').value).toBe(0.2)
    expect(RS.parseFactor('5').value).toBe(5)
    expect(RS.parseFactor('0.19').error).toBe('Factor must be between 0.2 and 5.')
    expect(RS.parseFactor('5.01').error).toBe('Factor must be between 0.2 and 5.')
    expect(RS.parseFactor('').error).toBe('Enter a factor')
    expect(RS.parseFactor('abc').error).toBe('Factor must be a number')
  })

  it('a from-date is the start of that day here, as the app sends it; not a date is null', () => {
    expect(RS.fromDate('2026-11-24')).toBe('2026-11-24T00:00:00.000Z')
    expect(RS.fromDate('2026-02-31')).toBeNull()
    expect(RS.fromDate('')).toBeNull()
    expect(RS.today(new Date(2026, 0, 5, 23, 59))).toBe('2026-01-05')
  })

  it('shows the time only when an entry does not start at midnight here', () => {
    expect(RS.sinceText('2026-11-24T00:00:00Z')).toBe('Nov 24, 2026')
    expect(RS.sinceText('2026-11-24T14:30:00Z')).toMatch(/^Nov 24, 2026,? 2:30\sPM$/)
  })

  const scales: RS.RoadScale[] = [
    { id: 1, valid_from: '2026-11-01T00:00:00Z', scale: 2.4, note: null },
    { id: 2, valid_from: '2026-12-01T00:00:00Z', scale: 1.5, note: null },
  ]

  it('a drive uses the latest entry from on or before its start, else ×1', () => {
    expect(RS.scaleAt(scales, new Date('2026-10-31T23:59:59Z'))).toBe(1)
    expect(RS.scaleAt(scales, new Date('2026-11-01T00:00:00Z'))).toBe(2.4)
    expect(RS.scaleAt(scales, new Date('2026-12-20T00:00:00Z'))).toBe(1.5)
    // the order the server sends them in doesn't matter
    expect(RS.scaleAt([...scales].reverse(), new Date('2026-12-20T00:00:00Z'))).toBe(1.5)
    expect(RS.scaleAt([])).toBe(1)
  })

  it('finds the entry a new one at the same time would change, however the time is written', () => {
    expect(RS.entryAt(scales, '2026-12-01T00:00:00.000Z')?.id).toBe(2)
    expect(RS.entryAt(scales, '2026-12-02T00:00:00.000Z')).toBeUndefined()
  })
})

describe('track outline, as the app reads it (Tracks.kt)', () => {
  it('turns GeoJSON [lon, lat] into lines of [lat, lon]', () => {
    expect(outlineLines({ type: 'LineString', coordinates: [[20, 10], [20.1, 10.1]] })).toEqual([[[10, 20], [10.1, 20.1]]])
    const ring = [[20, 10], [20.1, 10], [20.1, 10.1], [20, 10]]
    expect(outlineLines({ type: 'Polygon', coordinates: [ring] })).toHaveLength(1)
    expect(outlineLines({ type: 'MultiPolygon', coordinates: [[ring], [ring, ring]] })).toHaveLength(3)
    expect(outlineLines({ type: 'MultiLineString', coordinates: [[[20, 10], [20.1, 10]], [[21, 11], [21.1, 11]]] })).toHaveLength(2)
  })

  it('unwraps a Feature and drops what is not an outline', () => {
    expect(outlineLines({ type: 'Feature', geometry: { type: 'LineString', coordinates: [[20, 10], [20.1, 10.1]] } })).toHaveLength(1)
    expect(outlineLines({ type: 'Point', coordinates: [20, 10] })).toEqual([])
    expect(outlineLines({ type: 'LineString', coordinates: [[20, 10]] })).toEqual([])
    expect(outlineLines(null)).toEqual([])
    expect(outlineLines({ type: 'LineString', coordinates: 'bad' })).toEqual([])
  })

  it('reads a start line as a Point or a Feature holding one', () => {
    expect(pointOf({ type: 'Point', coordinates: [20, 10] })).toEqual([10, 20])
    expect(pointOf({ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [20, 10] } })).toEqual([10, 20])
    expect(pointOf({ type: 'LineString', coordinates: [[20, 10], [21, 11]] })).toBeNull()
    expect(pointOf(null)).toBeNull()
  })

  it('fits the outline into the thumbnail, north up, without stretching it', () => {
    // 0.01° of longitude by 0.01° of latitude near the equator: a square
    const [pts] = fitToBox([[[0, 0], [0, 0.01], [0.01, 0.01]]], 64, 64, 6)
    const xy = pts.split(' ').map((p) => p.split(',').map(Number))
    expect(xy[0]).toEqual([6, 58]) // south-west: left, bottom
    expect(xy[1][0]).toBeCloseTo(58, 0) // east: right
    expect(xy[2][1]).toBe(6) // north: top
    expect(fitToBox([], 64, 64, 6)).toEqual([])
  })
})
