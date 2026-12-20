// A car's CAN filter: the ids the dongle forwards, empty for all. Typed as the app takes it
// (CanFilter.kt): hex, with or without 0x, split by commas or spaces. The registry stores them
// sorted with duplicates dropped, so they're kept that way here too.

const MAX_IDS = 64
const MAX_ID = 0x1fffffff

export type Parsed = { ids: number[]; error?: undefined } | { ids?: undefined; error: string }

export function parseFilter(text: string): Parsed {
  const ids = new Set<number>()
  for (const raw of text.split(/[\s,]+/).filter(Boolean)) {
    const hex = raw.replace(/^0x/i, '')
    if (!/^[0-9a-f]+$/i.test(hex)) return { error: `"${raw}" isn't a hex CAN id` }
    const id = parseInt(hex, 16)
    if (id > MAX_ID) return { error: `${raw} is above 1FFFFFFF, the largest CAN id` }
    ids.add(id)
  }
  if (ids.size > MAX_IDS) return { error: `${ids.size} ids: the dongle takes at most ${MAX_IDS}` }
  return { ids: [...ids].sort((a, b) => a - b) }
}

/** "C9, 1E5": as the app writes it, so the same text works in both. */
export function formatFilter(ids: number[]): string {
  return ids.map((id) => id.toString(16).toUpperCase()).join(', ')
}

/** "0x0C9" for a standard (11-bit) id, "0x18FEF100" for an extended one. */
export function hexId(id: number): string {
  return '0x' + id.toString(16).toUpperCase().padStart(id <= 0x7ff ? 3 : 8, '0')
}
