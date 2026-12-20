// A car's road scales (registry /vehicles/{id}/road-scales, the app's RoadScales.kt): the factor
// its jolts are multiplied by so its road levels and hits match the baseline car. A drive uses the
// latest entry from on or before its start; the registry keys an entry by that time, so the same
// time again changes the entry instead of adding one.

import { dateText, dateTimeText } from './format'

export const MIN = 0.2
export const MAX = 5

export interface RoadScale {
  id: number
  valid_from: string
  scale: number
  note: string | null
}

/** The factor typed, or why it can't be used. */
export function parseFactor(text: string): { value: number; error?: undefined } | { value?: undefined; error: string } {
  const t = text.trim().replace(/^[×x]/i, '')
  if (!t) return { error: 'Enter a factor' }
  const x = Number(t)
  if (!Number.isFinite(x)) return { error: 'Factor must be a number' }
  if (x < MIN || x > MAX) return { error: `Factor must be between ${MIN} and ${MAX}.` }
  return { value: Math.round(x * 1000) / 1000 }
}

/** A "2026-11-24" from-date as the app sends it: the start of that day here, in UTC. Null if it isn't a date. */
export function fromDate(text: string): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text.trim())
  if (!m) return null
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])]
  const day = new Date(y, mo - 1, d)
  // Date rolls 2026-02-31 over into March: that's not the day typed
  if (day.getFullYear() !== y || day.getMonth() !== mo - 1 || day.getDate() !== d) return null
  return day.toISOString()
}

/** Today as "2026-11-24", here. */
export function today(now = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0')
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`
}

/** "Nov 24, 2026", with the time when an entry doesn't start at midnight here. */
export function sinceText(validFrom: string): string {
  const t = new Date(validFrom)
  const midnight = t.getHours() === 0 && t.getMinutes() === 0 && t.getSeconds() === 0
  return midnight ? dateText(validFrom) : dateTimeText(validFrom)
}

/** The entry a new one from `validFrom` would change, if any. */
export function entryAt(scales: RoadScale[], validFrom: string): RoadScale | undefined {
  const at = new Date(validFrom).getTime()
  return scales.find((s) => new Date(s.valid_from).getTime() === at)
}

/** The factor a drive starting `at` uses: the latest entry from on or before it, else 1. */
export function scaleAt(scales: RoadScale[], at: Date = new Date()): number {
  let best: RoadScale | null = null
  for (const s of scales) {
    const from = new Date(s.valid_from)
    if (from <= at && (!best || from > new Date(best.valid_from))) best = s
  }
  return best ? best.scale : 1
}
