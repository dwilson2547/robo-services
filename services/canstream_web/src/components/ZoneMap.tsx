import L from 'leaflet'
import { useEffect, useRef } from 'react'

import type { Zone } from '../api/client'
import * as C from '../lib/palette'
import { addOsmTiles } from '../lib/tiles'

export type LatLon = [number, number]

/** The whole world, when there is nothing of the user's to look at yet. */
const WORLD: { center: LatLon; zoom: number } = { center: [20, 0], zoom: 2 }
const START_ZOOM = 15
/** From further out than this a click or the map's middle is too rough to be a place. */
const PLACE_ZOOM = 12

/** A point as the API takes it: the map repeats sideways, and so do its longitudes. */
const latLon = (p: L.LatLng): LatLon => {
  const { lat, lng } = p.wrap()
  return [lat, lng]
}

/**
 * Privacy zones on OpenStreetMap tiles. Saved zones are circles (a click picks one to edit). While
 * a zone is being edited a click anywhere puts its pin there, or from far out zooms in first, and
 * the pin can be dragged. The first view fits the zones, or failing that `start` (where the user's
 * latest drive began), or shows the world. `onView` gives the map's middle, so a new zone can start
 * where the user is looking: null while the map is too far out to mean a place.
 */
export function ZoneMap(props: {
  zones: Zone[]
  /** the zone being edited; `at` is null until its pin is placed */
  editing: { at: LatLon | null; radius_m: number } | null
  start: LatLon | null
  onMove: (to: LatLon) => void
  onPick: (zone: Zone) => void
  onView: (center: LatLon | null) => void
}) {
  const { zones, editing, start } = props
  const el = useRef<HTMLDivElement>(null)
  const map = useRef<L.Map | null>(null)
  const saved = useRef<L.LayerGroup | null>(null)
  const pin = useRef<{ marker: L.Marker; circle: L.Circle } | null>(null)
  const placed = useRef(false)
  const cb = useRef(props)
  cb.current = props

  /** A click while a zone is being edited, on the map or on another zone's circle. */
  const place = (p: L.LatLng) => {
    const m = map.current!
    if (m.getZoom() < PLACE_ZOOM) m.setView(latLon(p), Math.min(m.getZoom() + 5, START_ZOOM))
    else cb.current.onMove(latLon(p))
  }

  useEffect(() => {
    const m = L.map(el.current!, { zoomSnap: 0.5, worldCopyJump: true }).setView(WORLD.center, WORLD.zoom)
    addOsmTiles(m)
    saved.current = L.layerGroup().addTo(m)
    map.current = m
    m.on('click', (e: L.LeafletMouseEvent) => {
      if (cb.current.editing) place(e.latlng)
    })
    m.on('moveend', () => cb.current.onView(m.getZoom() < PLACE_ZOOM ? null : latLon(m.getCenter())))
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
          if (cb.current.editing) place(e.latlng)
          else cb.current.onPick(z)
        })
        .addTo(layer)
    }
    if (placed.current) return
    if (zones.length) {
      const bounds = zones.map((z) => L.latLng(z.lat, z.lon).toBounds(z.radius_m * 2))
        .reduce((all, b) => all.extend(b))
      m.fitBounds(bounds, { padding: [24, 24], maxZoom: 16 })
      placed.current = true
    } else if (start && !pin.current) {
      m.setView(start, START_ZOOM)
      placed.current = true
    }
  }, [zones, start])

  // the zone being edited: a pin to drag and its circle
  useEffect(() => {
    const m = map.current!
    if (!editing?.at) {
      pin.current?.marker.remove()
      pin.current?.circle.remove()
      pin.current = null
      return
    }
    const at = L.latLng(editing.at)
    if (!pin.current) {
      const marker = L.marker(at, {
        draggable: true, keyboard: true, title: 'Drag to move the zone',
        icon: L.divIcon({ className: 'zone-pin', iconSize: [20, 20] }),
      }).addTo(m)
      marker.on('drag', () => pin.current?.circle.setLatLng(marker.getLatLng()))
      marker.on('dragend', () => {
        cb.current.onMove(latLon(marker.getLatLng()))
      })
      const circle = L.circle(at, { radius: editing.radius_m, color: C.WARN, weight: 2, dashArray: '6 4', fillOpacity: 0.2, interactive: false })
        .addTo(m)
      pin.current = { marker, circle }
    } else {
      pin.current.marker.setLatLng(at)
      pin.current.circle.setLatLng(at)
      pin.current.circle.setRadius(editing.radius_m)
    }
    if (!m.getBounds().contains(at)) m.panTo(at)
  }, [editing])

  return <div ref={el} className="map zone-map" role="application" aria-label="Privacy zones map" />
}
