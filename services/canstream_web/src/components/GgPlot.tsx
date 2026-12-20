import { type Point, gScale } from '../lib/track'

const SIZE = 300
const PAD = 22

/** The g-g plot: every second's g across (right +) and along (speeding up +), rings each 0.25 g. */
export function GgPlot({ points, cursor }: { points: Point[]; cursor: Point | null }) {
  const both = points.filter((p) => p.lonG !== null && p.latG !== null)
  const reach = gScale(both)
  const r = SIZE / 2 - PAD
  const c = SIZE / 2
  const px = (g: number) => c + (g / reach) * r
  const py = (g: number) => c - (g / reach) * r
  const rings: number[] = []
  for (let g = 0.25; g <= reach + 1e-9; g += 0.25) rings.push(g)
  return (
    <svg viewBox={`0 0 ${SIZE} ${SIZE}`} width="100%" role="img"
      aria-label={`g-g plot of ${both.length} seconds, up to ${reach} g`} data-testid="gg-plot">
      {rings.map((g) => (
        <g key={g}>
          <circle cx={c} cy={c} r={(g / reach) * r} fill="none" stroke="#30363D" />
          {/* on the upper-right diagonal, clear of the axis labels */}
          <text x={c + ((g / reach) * r) / Math.SQRT2 + 3} y={c - ((g / reach) * r) / Math.SQRT2 - 3} fill="#8B949E"
            fontSize={10}>{g.toFixed(2)}</text>
        </g>
      ))}
      <line x1={PAD} x2={SIZE - PAD} y1={c} y2={c} stroke="#30363D" />
      <line x1={c} x2={c} y1={PAD} y2={SIZE - PAD} stroke="#30363D" />
      <text x={c} y={12} fill="#8B949E" fontSize={11} textAnchor="middle">accel</text>
      <text x={c} y={SIZE - 4} fill="#8B949E" fontSize={11} textAnchor="middle">braking</text>
      <text x={4} y={c - 4} fill="#8B949E" fontSize={11}>left</text>
      <text x={SIZE - 4} y={c - 4} fill="#8B949E" fontSize={11} textAnchor="end">right</text>
      {both.map((p, i) => (
        <circle key={i} cx={px(p.latG!)} cy={py(p.lonG!)} r={2.2} fill="#4FC3F7" opacity={0.45} />
      ))}
      {cursor && cursor.latG !== null && cursor.lonG !== null && (
        <circle cx={px(cursor.latG)} cy={py(cursor.lonG)} r={6} fill="#FFFFFF" stroke="#0D1117" strokeWidth={2} />
      )}
    </svg>
  )
}
