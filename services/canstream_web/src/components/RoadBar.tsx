import { roadShares } from '../lib/summary'
import { ROAD_BANDS } from '../lib/track'

/** The road's shares as one bar, Smooth to Very rough; a level with nothing rated takes no room. */
export function RoadBar({ kmByLevel, ratedKm, big = false }: { kmByLevel: number[]; ratedKm: number; big?: boolean }) {
  const shares = roadShares(kmByLevel, ratedKm)
  const label = ROAD_BANDS.map((b, i) => `${Math.round(shares[i])}% ${b.label}`).join(', ')
  return (
    <div className={`roadbar${big ? ' big' : ''}`} role="img" aria-label={`Road: ${label}`} title={label}>
      {ROAD_BANDS.map((b, i) =>
        shares[i] > 0 ? <span key={b.label} style={{ width: `${shares[i]}%`, background: b.color }} /> : null)}
    </div>
  )
}
