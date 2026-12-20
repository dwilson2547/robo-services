import L from 'leaflet'
import { useEffect, useRef } from 'react'

import { outlineLines, pointOf } from '../lib/outline'
import * as C from '../lib/palette'
import { addOsmTiles } from '../lib/tiles'

/** A track's outline on OpenStreetMap tiles, with its start line when one is set. */
export function TrackMap({ geometry, startLine }: { geometry: unknown; startLine: unknown }) {
  const el = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const m = L.map(el.current!, { zoomSnap: 0.5 })
    addOsmTiles(m)
    const lines = outlineLines(geometry)
    for (const l of lines) L.polyline(l, { color: C.PRIMARY, weight: 4 }).addTo(m)
    const start = pointOf(startLine)
    if (start) {
      // as the app draws it: a white dot ringed in the page colour
      L.circleMarker(start, { radius: 7, color: C.BG, weight: 3, fillColor: C.CURSOR, fillOpacity: 1 })
        .bindTooltip('Start line').addTo(m)
    }
    const all = [...lines.flat(), ...(start ? [start] : [])]
    if (all.length) m.fitBounds(L.latLngBounds(all), { padding: [24, 24] })
    else m.setView([0, 0], 1)
    return () => {
      m.remove()
    }
  }, [geometry, startLine])
  return <div className="map" ref={el} data-testid="track-map" />
}
