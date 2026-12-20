import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react'

import { type Moment, momentColor } from '../lib/moments'
import * as C from '../lib/palette'
import { MAX_GAP_S, NO_VALUE, type Point, ROAD_BANDS } from '../lib/track'
import { type Units, duration, speedIn, speedUnit } from '../lib/units'

const LEFT = 132
const RIGHT = 16
const ROW_H = 64
const ROW_GAP = 14
const TOP = 16
const AXIS_H = 22

type Row =
  | { key: string; label: string; kind: 'ribbon' }
  | {
      key: string
      label: string
      kind: 'line'
      value: (p: Point) => number | null
      /** the y range; lines around zero get a symmetric one */
      min: number
      max: number
      /** the labels at the bottom and the top of the range */
      ticks: [string, string]
    }

/** A line row's tick labels, zero line and line, in its band of the chart starting at `top`. */
function LineRow({ row, top, points, x, plotW }: {
  row: Extract<Row, { kind: 'line' }>
  top: number
  points: Point[]
  x: (s: number) => number
  plotW: number
}) {
  const y = (v: number) => top + ROW_H - ((v - row.min) / (row.max - row.min)) * ROW_H
  return (
    <>
      <text x={LEFT - 8} y={top + ROW_H - 2} fill={C.MUTED} fontSize={11} textAnchor="end">{row.ticks[0]}</text>
      <text x={LEFT - 8} y={top + 32} fill={C.MUTED} fontSize={11} textAnchor="end">{row.ticks[1]}</text>
      {row.min < 0 && <line x1={LEFT} x2={LEFT + plotW} y1={y(0)} y2={y(0)} stroke={C.BORDER} />}
      <path d={linePath(points, row.value, x, y)} fill="none" stroke={C.PRIMARY} strokeWidth={1.6} strokeLinejoin="round" />
    </>
  )
}

function niceStep(totalS: number): number {
  const target = totalS / 8
  return [10, 30, 60, 120, 300, 600, 900, 1800, 3600].find((s) => s >= target) ?? 7200
}

function linePath(points: Point[], value: (p: Point) => number | null, x: (s: number) => number, y: (v: number) => number) {
  let d = ''
  let prev: Point | null = null
  for (const p of points) {
    const v = value(p)
    if (v === null) {
      prev = null
      continue
    }
    const joined = prev !== null && p.s - prev.s <= MAX_GAP_S
    d += `${joined ? 'L' : 'M'}${x(p.s).toFixed(1)},${y(v).toFixed(1)}`
    prev = p
  }
  return d
}

/**
 * The drive over time as small multiples (speed, the road, cornering and braking g), one axis of
 * drive time and one cursor shared with the map. Hover or drag moves the cursor; with focus, the
 * arrow keys step it a second at a time (ten with Shift).
 */
export function Timeline(props: {
  points: Point[]
  units: Units
  moments: Moment[]
  cursorS: number | null
  readout: string
  onCursor: (s: number) => void
}) {
  const { points, units } = props
  const box = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(900)
  useEffect(() => {
    const el = box.current
    if (!el) return
    const ro = new ResizeObserver(([entry]) => setWidth(Math.max(320, Math.round(entry.contentRect.width))))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const endS = points.length ? points[points.length - 1].s : 0
  const rows = useMemo<Row[]>(() => {
    const out: Row[] = []
    if (points.some((p) => p.kph !== null)) {
      const top = Math.max(10, ...points.map((p) => (p.kph === null ? 0 : speedIn(p.kph, units))))
      const max = Math.ceil(top / 10) * 10
      out.push({ key: 'speed', label: `Speed (${speedUnit(units)})`, kind: 'line', min: 0, max,
        value: (p) => (p.kph === null ? null : speedIn(p.kph, units)), ticks: ['0', String(max)] })
    }
    if (points.some((p) => p.road !== null)) out.push({ key: 'road', label: 'Road', kind: 'ribbon' })
    const sym = (vals: (number | null)[]) => {
      const peak = Math.max(0.3, ...vals.map((v) => (v === null ? 0 : Math.abs(v))))
      return Math.ceil(peak * 10) / 10
    }
    if (points.some((p) => p.latG !== null)) {
      const r = sym(points.map((p) => p.latG))
      out.push({ key: 'lat', label: 'Cornering g', kind: 'line', min: -r, max: r, value: (p) => p.latG,
        ticks: [`left ${r}`, `right ${r}`] })
    }
    if (points.some((p) => p.lonG !== null)) {
      const r = sym(points.map((p) => p.lonG))
      out.push({ key: 'lon', label: 'Braking / accel g', kind: 'line', min: -r, max: r, value: (p) => p.lonG,
        ticks: [`brake ${r}`, `accel ${r}`] })
    }
    return out
  }, [points, units])

  const plotW = width - LEFT - RIGHT
  const height = TOP + rows.length * (ROW_H + ROW_GAP) + AXIS_H
  const x = (s: number) => LEFT + (endS > 0 ? (s / endS) * plotW : 0)
  const sAt = (px: number) => Math.min(endS, Math.max(0, ((px - LEFT) / plotW) * endS))

  // hover moves the cursor too, like a crosshair; a touch or pen drags it
  const move = (e: PointerEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect()
    props.onCursor(sAt(((e.clientX - rect.left) / rect.width) * width))
  }

  const key = (e: KeyboardEvent<SVGSVGElement>) => {
    const step = e.shiftKey ? 10 : 1
    const now = props.cursorS ?? 0
    const to = e.key === 'ArrowRight' ? now + step : e.key === 'ArrowLeft' ? now - step
      : e.key === 'Home' ? 0 : e.key === 'End' ? endS : null
    if (to === null) return
    e.preventDefault()
    props.onCursor(Math.min(endS, Math.max(0, to)))
  }

  const step = niceStep(endS)
  const ticks: number[] = []
  for (let s = 0; s <= endS; s += step) ticks.push(s)

  return (
    <div className="timeline" ref={box}>
      <svg
        width={width}
        height={height}
        viewBox={`0 0 ${width} ${height}`}
        tabIndex={0}
        role="slider"
        aria-label="Drive timeline"
        aria-valuemin={0}
        aria-valuemax={Math.round(endS)}
        aria-valuenow={Math.round(props.cursorS ?? 0)}
        aria-valuetext={props.readout || 'No point chosen'}
        onPointerMove={move}
        onPointerDown={move}
        onKeyDown={key}
        data-testid="timeline"
      >
        {props.moments.map((m, i) =>
          m.s === null ? null : (
            <circle key={i} cx={x(m.s)} cy={TOP / 2} r={4} fill={momentColor(m)}
              stroke={m.kind === 'hit' ? C.TEXT : 'none'} strokeWidth={1.5} />
          ))}
        {rows.map((row, i) => {
          const top = TOP + i * (ROW_H + ROW_GAP)
          return (
            <g key={row.key} data-row={row.key}>
              <text x={0} y={top + 14} fill={C.TEXT} fontSize={13}>{row.label}</text>
              <rect x={LEFT} y={top} width={plotW} height={ROW_H} fill={C.BG} stroke={C.BORDER} />
              {row.kind === 'line' && <LineRow row={row} top={top} points={points} x={x} plotW={plotW} />}
              {row.kind === 'ribbon' &&
                points.map((p, j) => {
                  const next = points[j + 1]
                  const w = next && next.s - p.s <= MAX_GAP_S ? x(next.s) - x(p.s) : plotW / Math.max(1, endS)
                  const color = p.road === null ? NO_VALUE.color : ROAD_BANDS[p.road - 1].color
                  return <rect key={j} x={x(p.s)} y={top + 8} width={Math.max(0.5, w)} height={ROW_H - 16} fill={color}
                    opacity={p.road === null ? 0.35 : 1} />
                })}
            </g>
          )
        })}
        {ticks.map((s) => (
          <text key={s} x={x(s)} y={height - 6} fill={C.MUTED} fontSize={11} textAnchor="middle">{duration(s)}</text>
        ))}
        {props.cursorS !== null && (
          <line x1={x(props.cursorS)} x2={x(props.cursorS)} y1={TOP - 4} y2={height - AXIS_H} stroke={C.CURSOR}
            strokeWidth={1.5} data-testid="timeline-cursor" />
        )}
      </svg>
    </div>
  )
}
