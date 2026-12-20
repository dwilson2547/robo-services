import L from 'leaflet'
import { useEffect, useRef } from 'react'

import { type Moment, momentColor, momentDetail, momentTitle } from '../lib/moments'
import * as C from '../lib/palette'
import { type ColorBy, type Point, runs } from '../lib/track'
import type { Units } from '../lib/units'

/** How close to the route a click has to land to move the cursor there, in screen pixels. */
const PICK_PX = 24

function nearestByPixel(map: L.Map, points: Point[], at: L.LatLng, maxPx: number): Point | null {
  const target = map.latLngToContainerPoint(at)
  let best: Point | null = null
  let bestD = maxPx
  for (const p of points) {
    const d = map.latLngToContainerPoint([p.lat, p.lon]).distanceTo(target)
    if (d <= bestD) {
      best = p
      bestD = d
    }
  }
  return best
}

/**
 * The drive on OpenStreetMap tiles (as the app's map: free and keyless, attributed), coloured by
 * the chosen measure, with start and end, the moments, and the shared cursor. A click near the
 * route or on a moment moves the cursor there.
 */
export function RouteMap(props: {
  points: Point[]
  colorBy: ColorBy
  units: Units
  moments: Moment[]
  cursor: Point | null
  onPick: (s: number) => void
}) {
  const { points, colorBy, units, moments, cursor } = props
  const el = useRef<HTMLDivElement>(null)
  const map = useRef<L.Map | null>(null)
  const route = useRef<L.LayerGroup | null>(null)
  const marks = useRef<L.LayerGroup | null>(null)
  const cursorMark = useRef<L.CircleMarker | null>(null)
  const pick = useRef(props.onPick)
  pick.current = props.onPick
  const pts = useRef(points)
  pts.current = points

  useEffect(() => {
    const m = L.map(el.current!, { zoomSnap: 0.5 })
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    }).addTo(m)
    route.current = L.layerGroup().addTo(m)
    marks.current = L.layerGroup().addTo(m)
    m.on('click', (e: L.LeafletMouseEvent) => {
      const p = nearestByPixel(m, pts.current, e.latlng, PICK_PX)
      if (p) pick.current(p.s)
    })
    map.current = m
    return () => {
      m.remove()
      map.current = null
      cursorMark.current = null
    }
  }, [])

  useEffect(() => {
    if (map.current && points.length) {
      map.current.fitBounds(L.latLngBounds(points.map((p) => [p.lat, p.lon] as L.LatLngTuple)), { padding: [24, 24] })
    }
  }, [points])

  useEffect(() => {
    const layer = route.current
    if (!layer) return
    layer.clearLayers()
    for (const run of runs(points, colorBy, units)) {
      L.polyline(run.points.map((p) => [p.lat, p.lon] as L.LatLngTuple), {
        color: run.band.color, weight: 5, opacity: 0.95, interactive: false,
      }).addTo(layer)
    }
    const ends: [Point | undefined, string, string][] = [
      [points[0], C.GOOD, 'Start'], [points[points.length - 1], C.BAD, 'End']]
    for (const [p, color, label] of ends) {
      if (p) {
        L.circleMarker([p.lat, p.lon], { radius: 6, color: C.BG, weight: 2, fillColor: color, fillOpacity: 1, interactive: false })
          .bindTooltip(label).addTo(layer)
      }
    }
  }, [points, colorBy, units])

  useEffect(() => {
    const layer = marks.current
    if (!layer) return
    layer.clearLayers()
    for (const mo of moments) {
      if (mo.lat === null || mo.lon === null) continue
      const isHit = mo.kind === 'hit'
      const marker = L.circleMarker([mo.lat, mo.lon], {
        radius: 7, color: isHit ? C.TEXT : C.BG, weight: 2, fillColor: momentColor(mo), fillOpacity: 1,
      })
      marker.bindTooltip(`${momentTitle(mo)} · ${momentDetail(mo, units)}`)
      marker.on('click', (e: L.LeafletMouseEvent) => {
        L.DomEvent.stopPropagation(e)
        if (mo.s !== null) pick.current(mo.s)
        else {
          const p = map.current && nearestByPixel(map.current, pts.current, e.latlng, PICK_PX)
          if (p) pick.current(p.s)
        }
      })
      marker.addTo(layer)
    }
  }, [moments, units])

  useEffect(() => {
    const m = map.current
    if (!m) return
    if (!cursor) {
      cursorMark.current?.remove()
      cursorMark.current = null
      return
    }
    const at: L.LatLngTuple = [cursor.lat, cursor.lon]
    if (!cursorMark.current) {
      cursorMark.current = L.circleMarker(at, {
        radius: 8, color: C.BG, weight: 3, fillColor: C.CURSOR, fillOpacity: 1, interactive: false,
      }).addTo(m)
    } else {
      cursorMark.current.setLatLng(at)
    }
    cursorMark.current.bringToFront()
    if (!m.getBounds().pad(-0.1).contains(at)) m.panTo(at)
  }, [cursor])

  return <div className="map" ref={el} data-testid="route-map" aria-label="Map of the drive" />
}
