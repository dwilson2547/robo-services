import { type CSSProperties, type ReactNode, useMemo, useState } from 'react'

import type { Moment } from '../lib/moments'
import { COLOR_BY, type ColorBy, type Point, has, legend } from '../lib/track'
import type { Units } from '../lib/units'
import { type Car, RouteMap } from './RouteMap'

/** The route on the map, coloured by a measure the car gives, with its legend; `children` go below the map. */
export function RouteCard({ points, units, moments, cursor, onPick, car, children }: {
  points: Point[]
  units: Units
  moments: Moment[]
  cursor?: Point | null
  onPick?: (s: number) => void
  car?: Car
  children?: ReactNode
}) {
  const available = useMemo(() => COLOR_BY.filter((c) => has(c.id, points)), [points])
  const [chosen, setChosen] = useState<ColorBy>('speed')
  const colorBy = available.some((c) => c.id === chosen) ? chosen : available[0]?.id ?? 'speed'
  return (
    <div className="card">
      <div className="map-head">
        <div role="group" aria-label="Colour the route by" className="chips">
          {available.map((c) => (
            <button key={c.id} className="chip" aria-pressed={c.id === colorBy} onClick={() => setChosen(c.id)}>{c.label}</button>
          ))}
        </div>
        <div className="legend" data-testid="legend">
          {legend(colorBy, units, points).map((b) => (
            <span key={b.label} style={{ '--c': b.color } as CSSProperties}>{b.label}</span>
          ))}
        </div>
      </div>
      <RouteMap points={points} colorBy={colorBy} units={units} moments={moments} cursor={cursor} onPick={onPick} car={car} />
      {children}
    </div>
  )
}
