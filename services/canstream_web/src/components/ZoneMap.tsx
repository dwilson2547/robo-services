import L from 'leaflet'
import { useEffect, useRef } from 'react'

import type { Zone, ZoneIn } from '../api/client'
import * as C from '../lib/palette'
import { addOsmTiles } from '../lib/tiles'

export type LatLon = [number, number]

/** The whole world, when there is nothing of the user's to look at yet. */
const WORLD: { center: LatLon; zoom: number } = { center: [20, 0], zoom: 2 }
const START_ZOOM = 15

/**
 * Privacy zones on OpenStreetMap tiles. Saved zones are circles (a click picks one to edit); the
 * zone being edited has a pin to drag, and a click on the map moves it there. The first view fits
 * the zones, or failing that `start` (where the user's latest drive began), or shows the world.
 * `onView` follows the map's centre, so a new zone can start where the user is looking.
 */
export function ZoneMap(props: {
  zones: Zone[]
  editing: Pick<ZoneIn, 'lat' | 'lon' | 'radius_m'> | null
  start: LatLon | null
  onMove: (to: LatLon) => void
  onPick: (zone: Zone) => void
  onView: (center: LatLon) => void
}) {
  const { zones, editing, start } = props
  const el = useRef<HTMLDivElement>(null)
  const map = useRef<L.Map | null>(null)
  const saved = useRef<L.LayerGroup | null>(null)
  const pin = useRef<{ marker: L.Marker; circle: L.Circle } | null>(null)
  const placed = useRef(false)
  const cb = useRef(props)
  cb.current = props

  useEffect(() => {
    const m = L.map(el.current!, { zoomSnap: 0.5 }).setView(WORLD.center, WORLD.zoom)
    addOsmTiles(m)
    saved.current = L.layerGroup().addTo(m)
    m.on('click', (e: L.LeafletMouseEvent) => {
      if (pin.current) cb.current.onMove([e.latlng.lat, e.latlng.lng])
    })
    const viewed = () => {
      const c = m.getCenter()
      cb.current.onView([c.lat, c.lng])
    }
    m.on('moveend', viewed)
    viewed()
    map.current = m
    return () => {
      m.remove()
      map.current = null
      pin.current = null
      placed.current = false
    }
  }, [])

  // saved zones; the first time there is something to show, the view goes to it
  useEffect(() => {
    const m = map.current!
    const layer = saved.current!
    layer.clearLayers()
    for (const z of zones) {
      L.circle([z.lat, z.lon], { radius: z.radius_m, color: C.PRIMARY, weight: 2, fillOpacity: 0.15 })
        .bindTooltip(z.name)
        .on('click', (e) => {
          L.DomEvent.stopPropagation(e)
          cb.current.onPick(z)
        })
        .addTo(layer)
    }
    if (placed.current) return
    if (zones.length) {
      const bounds = zones.map((z) => L.latLng(z.lat, z.lon).toBounds(z.radius_m * 2))
        .reduce((all, b) => all.extend(b))
      m.fitBounds(bounds, { padding: [24, 24], maxZoom: 16 })
      placed.current = true
    } else if (start) {
      m.setView(start, START_ZOOM)
      placed.current = true
    }
  }, [zones, start])

  // the zone being edited: a pin to drag and its circle
  useEffect(() => {
    const m = map.current!
    if (!editing) {
      pin.current?.marker.remove()
      pin.current?.circle.remove()
      pin.current = null
      return
    }
    const at = L.latLng(editing.lat, editing.lon)
    if (!pin.current) {
      const marker = L.marker(at, {
        draggable: true, keyboard: true, title: 'Drag to move the zone',
        icon: L.divIcon({ className: 'zone-pin', iconSize: [20, 20] }),
      }).addTo(m)
      marker.on('drag', () => pin.current?.circle.setLatLng(marker.getLatLng()))
      marker.on('dragend', () => {
        const p = marker.getLatLng()
        cb.current.onMove([p.lat, p.lng])
      })
      const circle = L.circle(at, { radius: editing.radius_m, color: C.WARN, weight: 2, dashArray: '6 4', fillOpacity: 0.2, interactive: false })
        .addTo(m)
      pin.current = { marker, circle }
      if (!m.getBounds().contains(at)) m.panTo(at)
    } else {
      pin.current.marker.setLatLng(at)
      pin.current.circle.setLatLng(at)
      pin.current.circle.setRadius(editing.radius_m)
    }
  }, [editing])

  return <div ref={el} className="map zone-map" role="application" aria-label="Privacy zones map" />
}
