import * as C from '../lib/palette'
import { type Readings, gScale } from '../lib/track'

const SIZE = 300
const PAD = 22

/**
 * The g-g plot: every second's g across (right +) and along (speeding up +), rings each 0.25 g.
 * With `trail` the seconds are the last few of a live drive: a line that fades towards the oldest.
 * `reach`, in g, keeps the rings where they are while the seconds change.
 */
export function GgPlot({ points, cursor, trail = false, reach = gScale(points) }: {
  points: Readings[]
  cursor: Readings | null
  trail?: boolean
  reach?: number
}) {
  const both = points.flatMap((p) => (p.lonG !== null && p.latG !== null ? [{ s: p.s, lat: p.latG, lon: p.lonG }] : []))
  const r = SIZE / 2 - PAD
  const c = SIZE / 2
  const px = (g: number) => c + (g / reach) * r
  const py = (g: number) => c - (g / reach) * r
  const rings: number[] = []
  for (let g = 0.25; g <= reach + 1e-9; g += 0.25) rings.push(g)
  return (
    <svg viewBox={`0 0 ${SIZE} ${SIZE}`} width="100%" role="img"
      aria-label={`g-g plot of ${both.length} seconds, up to ${reach} g`} data-testid="gg-plot">
      {rings.map((g) => {
        const rr = (g / reach) * r
        return (
          <g key={g}>
            <circle cx={c} cy={c} r={rr} fill="none" stroke={C.BORDER} />
            {/* on the upper-right diagonal, clear of the axis labels */}
            <text x={c + rr / Math.SQRT2 + 3} y={c - rr / Math.SQRT2 - 3} fill={C.MUTED} fontSize={10}>{g.toFixed(2)}</text>
          </g>
        )
      })}
      <line x1={PAD} x2={SIZE - PAD} y1={c} y2={c} stroke={C.BORDER} />
      <line x1={c} x2={c} y1={PAD} y2={SIZE - PAD} stroke={C.BORDER} />
      <text x={c} y={12} fill={C.MUTED} fontSize={11} textAnchor="middle">accel</text>
      <text x={c} y={SIZE - 4} fill={C.MUTED} fontSize={11} textAnchor="middle">braking</text>
      <text x={4} y={c - 4} fill={C.MUTED} fontSize={11}>left</text>
      <text x={SIZE - 4} y={c - 4} fill={C.MUTED} fontSize={11} textAnchor="end">right</text>
      {trail
        ? both.slice(1).map((p, i) => (
          <line key={p.s} x1={px(both[i].lat)} y1={py(both[i].lon)} x2={px(p.lat)} y2={py(p.lon)} stroke={C.PRIMARY}
            strokeWidth={2.5} strokeLinecap="round" opacity={(i + 1) / both.length} />
        ))
        : both.map((p) => (
          <circle key={p.s} cx={px(p.lat)} cy={py(p.lon)} r={2.2} fill={C.PRIMARY} opacity={0.45} />
        ))}
      {cursor && cursor.latG !== null && cursor.lonG !== null && (
        <circle cx={px(cursor.latG)} cy={py(cursor.lonG)} r={6} fill={C.CURSOR} stroke={C.BG} strokeWidth={2} />
      )}
    </svg>
  )
}
