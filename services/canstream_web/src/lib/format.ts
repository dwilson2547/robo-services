import type { SessionState } from '../api/client'

/** "Tue, Dec 1, 6:00 PM" in the viewer's time zone; "Drive <id>" without a start time. */
export function driveTitle(startedAt: string | null, id: string): string {
  if (!startedAt) return `Drive ${id}`
  return new Date(startedAt).toLocaleString(undefined, {
    weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit',
  })
}

const DAY: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric', year: 'numeric' }

/** "Nov 24, 2026" in the viewer's time zone. */
export function dateText(iso: string): string {
  return new Date(iso).toLocaleDateString(undefined, DAY)
}

/** "Nov 24, 2026, 6:20 PM" in the viewer's time zone. */
export function dateTimeText(iso: string): string {
  return new Date(iso).toLocaleString(undefined, { ...DAY, hour: 'numeric', minute: '2-digit' })
}

/** "6:20 PM" in the viewer's time zone. */
export function timeText(iso: string): string {
  return new Date(iso).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
}

/** The data-state pill of a drive: its words and tone. */
export function stateLabel(state: SessionState, pct: number | null): { text: string; tone: 'good' | 'warn' | 'live' } {
  switch (state) {
    case 'open': return { text: 'Recording', tone: 'live' }
    case 'unterminated': return { text: 'No end received', tone: 'warn' }
    case 'complete': return { text: 'Complete', tone: 'good' }
    case 'incomplete':
      if (pct === null) return { text: 'Incomplete', tone: 'warn' }
      return { text: pct <= 0 ? 'Nothing arrived' : `${Math.round(pct)}% arrived`, tone: 'warn' }
  }
}
