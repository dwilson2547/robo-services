// How shares and privacy zones read on screen, and the choices the Share dialog turns into a share.

import type { AppSession, Person, Share } from '../api/client'
import { dateText, dateTimeText, driveTitle } from './format'
import { KM_PER_MI, type Units } from './units'

/** "Sam K.", "Sam K. and 1 more": who can see a drive, by the first name in the list. */
export function audience(people: Person[]): string {
  if (people.length === 0) return ''
  return people.length === 1 ? people[0].name : `${people[0].name} and ${people.length - 1} more`
}

/** "Sam K.'s Miata": a car someone shared with you. */
export function theirCar(owner: Person, carName: string): string {
  return `${owner.name}'s ${carName}`
}

/** Whose drive is live: "Your Impala", "Sam K.'s Miata", or "Your drive" without a car. */
export function liveName(s: Pick<AppSession, 'owner' | 'vehicle_name'>): string {
  const what = s.vehicle_name ?? 'drive'
  return s.owner ? theirCar(s.owner, what) : `Your ${what}`
}

/** "Sam K.", "Sam K. and Kim", "Sam K., Kim and Lee". */
export function names(people: string[]): string {
  if (people.length < 2) return people.join('')
  return `${people.slice(0, -1).join(', ')} and ${people[people.length - 1]}`
}

/** "drive of Tue, Dec 1, 2026, 6:00 PM", or "drive s1" for one whose start never arrived. */
export function driveOf(startedAt: string | null, id: string): string {
  return startedAt ? `drive of ${driveTitle(startedAt, id)}` : `drive ${id}`
}

/** What a share covers: one drive (with its car) or every drive of a car. */
export function shareWhat(s: Share): string {
  if (s.kind === 'car') return `Every drive of ${s.vehicle_name ?? 'a car'}`
  const drive = driveOf(s.started_at, s.source_session ?? '')
  const title = `D${drive.slice(1)}`
  return s.vehicle_name ? `${title} · ${s.vehicle_name}` : title
}

/** When a share ends: "Never", "Dec 21, 2026, 10:00 AM", or "Ended Dec 20, 2026". */
export function endsText(s: Pick<Share, 'ends_at' | 'active'>): string {
  if (s.ends_at === null) return 'Never'
  return s.active ? dateTimeText(s.ends_at) : `Ended ${dateText(s.ends_at)}`
}

/** What letting someone watch means, and what they get without it. */
export const LIVE_HELP = 'They can follow a drive live while it is recorded. Without this it opens for them once it is over.'

export type Ends = 'never' | '24h' | '7d' | 'date'

export const ENDS_LABELS: Record<Ends, string> = {
  never: 'Never (until you remove it)',
  '24h': 'In 24 hours',
  '7d': 'In 7 days',
  date: 'At the end of a day',
}

const HOUR_MS = 3_600_000

/** Today's date as a date input shows it ("2026-12-20"), in the viewer's time zone. */
export function todayInput(now: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}

/**
 * The end a choice means, as the API takes it, or why it can't be used. A day ends at the
 * midnight after it in the viewer's time zone, so today is fine and yesterday is not.
 */
export function endsAt(choice: Ends, day: string, now: Date): { value: string | null } | { error: string } {
  if (choice === 'never') return { value: null }
  if (choice === '24h') return { value: new Date(now.getTime() + 24 * HOUR_MS).toISOString() }
  if (choice === '7d') return { value: new Date(now.getTime() + 7 * 24 * HOUR_MS).toISOString() }
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day)
  if (!m) return { error: 'Pick the day it ends' }
  const end = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + 1)
  if (end.getTime() <= now.getTime()) return { error: 'Pick today or a later day' }
  return { value: end.toISOString() }
}

export const ZONE_MIN_M = 100
export const ZONE_MAX_M = 2000

/** A zone's radius: "300 m" / "1.2 km", or "980 ft" / "0.75 mi". */
export function zoneSize(m: number, u: Units): string {
  if (u === 'metric') return m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(1)} km`
  const ft = m * 3.28084
  return ft < 1000 ? `${Math.round(ft)} ft` : `${(m / 1000 / KM_PER_MI).toFixed(2)} mi`
}
