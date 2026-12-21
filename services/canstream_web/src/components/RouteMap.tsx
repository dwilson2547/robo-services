import L from 'leaflet'
import { useEffect, useRef } from 'react'

import { type Moment, momentColor, momentDetail, momentTitle } from '../lib/moments'
import * as C from '../lib/palette'
import { addOsmTiles } from '../lib/tiles'
import { type ColorBy, type Point, type Run, runs } from '../lib/track'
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

/** The car on a drive still being recorded. */
export interface Car {
  /** null: out of the viewer's sight */
  at: Point | null
  /** which way it points: 0 north, 90 east; null when it hasn't moved yet */
  heading: number | null
  /** keep the map on it */
  follow: boolean
  /** the viewer moved the map away by hand */
  onLetGo: () => void
}

/** Close enough to see which street the car is on. */
const CAR_ZOOM = 16

const CAR_ICON = '<svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true">'
  + '<path class="arrow" d="M12 2 20 21 12 16.5 4 21Z"/><circle class="spot" cx="12" cy="12" r="7"/></svg>'

const sameRun = (a: Run, b: Run) =>
  a.band.color === b.band.color && a.points.length === b.points.length && a.points.every((p, i) => p === b.points[i])

const stillness = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches

/**
 * The drive on OpenStreetMap tiles (as the app's map: free and keyless, attributed), coloured by
 * the chosen measure, with start and end, the moments, and the shared cursor. A click near the
 * route or on a moment moves the cursor there. While the drive is recorded it has the car instead
 * of an end and a cursor, and stays on it until the viewer drags the map.
 */
export function RouteMap(props: {
  points: Point[]
  colorBy: ColorBy
  units: Units
  moments: Moment[]
  cursor?: Point | null
  onPick?: (s: number) => void
  car?: Car
}) {
  const { points, colorBy, units, moments, cursor = null, car } = props
  const el = useRef<HTMLDivElement>(null)
  const map = useRef<L.Map | null>(null)
  const route = useRef<L.LayerGroup | null>(null)
  const drawn = useRef<{ run: Run; line: L.Polyline }[]>([])
  const ends = useRef<L.LayerGroup | null>(null)
  const marks = useRef<L.LayerGroup | null>(null)
  const cursorMark = useRef<L.CircleMarker | null>(null)
  const carMark = useRef<L.Marker | null>(null)
  const placed = useRef(false)
  // the props as of the last render, for the map's own events
  const latest = useRef(props)
  latest.current = props

  useEffect(() => {
    const m = L.map(el.current!, { zoomSnap: 0.5 })
    addOsmTiles(m)
    // under everything else, however late a stretch is drawn
    m.createPane('route').style.zIndex = '390'
    route.current = L.layerGroup().addTo(m)
    ends.current = L.layerGroup().addTo(m)
    marks.current = L.layerGroup().addTo(m)
    drawn.current = []
    placed.current = false
    m.on('click', (e: L.LeafletMouseEvent) => {
      const p = nearestByPixel(m, latest.current.points, e.latlng, PICK_PX)
      if (p) latest.current.onPick?.(p.s)
    })
    m.on('dragstart', () => latest.current.car?.onLetGo())
    m.on('keydown', (e: L.LeafletKeyboardEvent) => {
      if (e.originalEvent.key.startsWith('Arrow')) latest.current.car?.onLetGo()
    })
    map.current = m
    return () => {
      m.remove()
      map.current = null
      cursorMark.current = null
      carMark.current = null
    }
  }, [])

  // the first view: the whole route, or the car; after that the map is the viewer's (or follows the car)
  useEffect(() => {
    const m = map.current
    if (!m || placed.current || points.length === 0) return
    placed.current = true
    const at = latest.current.car?.at
    if (at) m.setView([at.lat, at.lon], CAR_ZOOM)
    else m.fitBounds(L.latLngBounds(points.map((p) => [p.lat, p.lon] as L.LatLngTuple)), { padding: [24, 24], maxZoom: 18 })
  }, [points])

  // a live drive changes at its end every second: only the stretches that differ are drawn again
  useEffect(() => {
    const layer = route.current
    if (!layer) return
    const next = runs(points, colorBy, units)
    let same = 0
    while (same < next.length && same < drawn.current.length && sameRun(next[same], drawn.current[same].run)) same++
    for (const { line } of drawn.current.splice(same)) layer.removeLayer(line)
    for (const run of next.slice(same)) {
      const line = L.polyline(run.points.map((p) => [p.lat, p.lon] as L.LatLngTuple), {
        color: run.band.color, weight: 5, opacity: 0.95, interactive: false, pane: 'route',
      }).addTo(layer)
      drawn.current.push({ run, line })
    }
  }, [points, colorBy, units])

  const first = points[0]
  const last = car ? undefined : points[points.length - 1]
  useEffect(() => {
    const layer = ends.current
    if (!layer) return
    layer.clearLayers()
    const at: [Point | undefined, string, string][] = [[first, C.GOOD, 'Start'], [last, C.BAD, 'End']]
    for (const [p, color, label] of at) {
      if (p) {
        L.circleMarker([p.lat, p.lon], { radius: 6, color: C.BG, weight: 2, fillColor: color, fillOpacity: 1, interactive: false })
          .bindTooltip(label).addTo(layer)
      }
    }
  }, [first, last])

  const at = car?.at ?? null
  const bearing = car?.heading ?? null
  useEffect(() => {
    const m = map.current
    if (!m) return
    if (!at) {
      carMark.current?.remove()
      carMark.current = null
      return
    }
    carMark.current ??= L.marker([at.lat, at.lon], {
      icon: L.divIcon({ className: 'car-mark', html: CAR_ICON, iconSize: [24, 24] }),
      interactive: false, keyboard: false, zIndexOffset: 1000,
    }).addTo(m)
    carMark.current.setLatLng([at.lat, at.lon])
    const icon = carMark.current.getElement()!
    icon.classList.toggle('moving', bearing !== null)
    icon.querySelector('svg')!.style.transform = bearing === null ? '' : `rotate(${bearing}deg)`
  }, [at, bearing])

  const follow = car?.follow ?? false
  useEffect(() => {
    const m = map.current
    if (!m) return
    // zooming keeps a followed car in the middle; otherwise it goes in where the pointer is
    m.options.scrollWheelZoom = m.options.touchZoom = m.options.doubleClickZoom = follow ? 'center' : true
    if (follow && at) m.panTo([at.lat, at.lon], { animate: !stillness(), duration: 0.8 })
  }, [follow, at])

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
        const s = mo.s ?? nearestByPixel(map.current!, latest.current.points, e.latlng, PICK_PX)?.s
        if (s !== undefined) latest.current.onPick?.(s)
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
