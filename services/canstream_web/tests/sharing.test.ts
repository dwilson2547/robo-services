import { describe, expect, it } from 'vitest'

import type { Person, Share } from '../src/api/client'
import { audience, endsAt, endsText, shareWhat, theirCar, todayInput, zoneSize } from '../src/lib/sharing'

const person = (id: number, name: string): Person => ({ id, name, email: `${id}@example.com` })
const [ann, bo, cy] = [person(1, 'Ann'), person(2, 'Bo'), person(3, 'Cy')]

const share = (over: Partial<Share>): Share => ({
  id: 1, kind: 'drive', source_session: 's1', started_at: '2026-12-01T18:00:00Z', vehicle_id: 1, vehicle_name: 'Test car',
  owner: ann, grantee: bo, include_live: false, ends_at: null, created_at: '2026-12-02T00:00:00Z', active: true, hidden: false,
  waiting: false,
  ...over,
})

describe('who and what a share is', () => {
  it('names the first person and counts the rest', () => {
    expect(audience([])).toBe('')
    expect(audience([ann])).toBe('Ann')
    expect(audience([ann, bo, cy])).toBe('Ann and 2 more')
  })

  it('says whose car it is, and what is shared', () => {
    expect(theirCar(ann, 'Roadster')).toBe("Ann's Roadster")
    expect(shareWhat(share({ kind: 'car', source_session: null, started_at: null }))).toBe('Every drive of Test car')
    expect(shareWhat(share({}))).toMatch(/^Drive of .*2026.* · Test car$/)
    expect(shareWhat(share({ vehicle_id: null, vehicle_name: null }))).not.toContain('·')
  })

  it('a drive that never sent its start is named by its id, not by a broken date', () => {
    expect(shareWhat(share({ started_at: null }))).toBe('Drive s1 · Test car')
  })
})

describe('when a share ends', () => {
  // a local afternoon, whatever the time zone the tests run in
  const now = new Date(2026, 11, 20, 15, 30)

  it('never, in a day or in a week', () => {
    expect(endsAt('never', '', now)).toEqual({ value: null })
    expect(endsAt('24h', '', now)).toEqual({ value: new Date(now.getTime() + 86_400_000).toISOString() })
    expect(endsAt('7d', '', now)).toEqual({ value: new Date(now.getTime() + 7 * 86_400_000).toISOString() })
  })

  it('a picked day lasts until the local midnight after it, so today still works', () => {
    expect(todayInput(now)).toBe('2026-12-20')
    expect(endsAt('date', '2026-12-20', now)).toEqual({ value: new Date(2026, 11, 21).toISOString() })
    // the month and the year roll over
    expect(endsAt('date', '2026-12-31', now)).toEqual({ value: new Date(2027, 0, 1).toISOString() })
  })

  it('refuses no day, a broken one and a day gone by', () => {
    expect(endsAt('date', '', now)).toEqual({ error: 'Pick the day it ends' })
    expect(endsAt('date', 'soon', now)).toEqual({ error: 'Pick the day it ends' })
    expect(endsAt('date', '2026-12-19', now)).toEqual({ error: 'Pick today or a later day' })
  })

  it('reads as never, a time, or ended', () => {
    expect(endsText({ ends_at: null, active: true })).toBe('Never')
    expect(endsText({ ends_at: '2026-12-25T12:00:00Z', active: true })).toMatch(/Dec 25, 2026/)
    expect(endsText({ ends_at: '2026-12-10T12:00:00Z', active: false })).toMatch(/^Ended Dec 10, 2026$/)
  })
})

describe('a zone\'s size', () => {
  it('is metres or feet when small, kilometres or miles when large', () => {
    expect(zoneSize(300, 'metric')).toBe('300 m')
    expect(zoneSize(1000, 'metric')).toBe('1.0 km')
    expect(zoneSize(300, 'imperial')).toBe('984 ft')
    expect(zoneSize(2000, 'imperial')).toBe('1.24 mi')
  })
})
