// A track's outline from its GeoJSON (the registry's tracks.geometry, from OpenStreetMap), as lines
// of [lat, lon]: what the app's Outline.lines reads (Tracks.kt). A Feature is unwrapped; other
// geometry types have no outline.

export type LatLon = [number, number]

type Geometry = { type?: unknown; coordinates?: unknown; geometry?: unknown }

const line = (coords: unknown): LatLon[] =>
  Array.isArray(coords)
    ? coords.flatMap((p) => (Array.isArray(p) && typeof p[0] === 'number' && typeof p[1] === 'number' ? [[p[1], p[0]] as LatLon] : []))
    : []

const each = (coords: unknown): unknown[] => (Array.isArray(coords) ? coords : [])

export function outlineLines(geometry: unknown): LatLon[][] {
  if (!geometry || typeof geometry !== 'object') return []
  const g0 = geometry as Geometry
  const g = (g0.geometry && typeof g0.geometry === 'object' ? g0.geometry : g0) as Geometry
  const c = g.coordinates
  const lines = (() => {
    switch (g.type) {
      case 'LineString': return [line(c)]
      case 'MultiLineString':
      case 'Polygon': return each(c).map(line)
      case 'MultiPolygon': return each(c).flatMap((poly) => each(poly).map(line))
      default: return []
    }
  })()
  return lines.filter((l) => l.length >= 2)
}

/** A track's start line as [lat, lon]: a GeoJSON Point, or a Feature holding one (as the registry's
 *  lap code reads it, track_metrics._start_point); else null. */
export function pointOf(startLine: unknown): LatLon | null {
  const g0 = startLine as Geometry | null
  const g = (g0?.type === 'Feature' ? g0.geometry : g0) as Geometry | null
  if (!g || g.type !== 'Point' || !Array.isArray(g.coordinates)) return null
  const [lon, lat] = g.coordinates as unknown[]
  return typeof lat === 'number' && typeof lon === 'number' ? [lat, lon] : null
}

/**
 * The lines fitted into a w×h box with `pad` around, north up, as SVG polyline points. Longitude
 * is narrowed by cos(latitude) so the shape isn't stretched sideways.
 */
export function fitToBox(lines: LatLon[][], w: number, h: number, pad: number): string[] {
  const all = lines.flat()
  if (!all.length) return []
  const k = Math.cos((all.reduce((s, p) => s + p[0], 0) / all.length) * (Math.PI / 180))
  const xs = all.map((p) => p[1] * k)
  const ys = all.map((p) => p[0])
  const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)]
  const span = Math.max(x1 - x0, y1 - y0) || 1
  const s = Math.min(w - 2 * pad, h - 2 * pad) / span
  const ox = (w - (x1 - x0) * s) / 2
  const oy = (h - (y1 - y0) * s) / 2
  return lines.map((l) => l.map(([lat, lon]) => `${(ox + (lon * k - x0) * s).toFixed(1)},${(oy + (y1 - lat) * s).toFixed(1)}`).join(' '))
}
