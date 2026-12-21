import { type PointerEvent, useState } from 'react'

import { linePath, useWidth } from '../lib/chart'
import { type Second, lastSeconds } from '../lib/live'
import * as C from '../lib/palette'
import { pointAt } from '../lib/track'
import { type Units, speedIn, speedUnit } from '../lib/units'

const SPAN_S = 120
const LEFT = 34
const RIGHT = 8
const PLOT_H = 72
const PAD = 6
/** The axis: seconds before the newest one. */
const TICKS: [number, string][] = [[120, '−2:00'], [90, '−1:30'], [60, '−1:00'], [30, '−0:30'], [0, 'newest']]

interface Strip {
  key: string
  label: string
  unit: string
  max: number
  value: (x: Second) => number | null
}

/**
 * Speed and throttle over the last two minutes, scrolling left as seconds arrive. Pointing at
 * either reads both at that moment.
 */
export function LastMinutes({ seconds, units, lastSeen }: {
  seconds: Second[]
  units: Units
  /** they end when the car was last seen, not now */
  lastSeen: boolean
}) {
  const [box, width] = useWidth(240)
  const [agoS, setAgoS] = useState<number | null>(null)
  const shown = lastSeconds(seconds, SPAN_S)
  const end = shown[shown.length - 1].s

  const kph = (x: Second) => (x.kph === null ? null : speedIn(x.kph, units))
  const top = shown.reduce((m, x) => Math.max(m, kph(x) ?? 0), 0)
  const strips: Strip[] = []
  if (seconds.some((x) => x.kph !== null)) {
    strips.push({ key: 'speed', label: 'Speed', unit: ` ${speedUnit(units)}`, max: Math.max(20, Math.ceil(top / 20) * 20), value: kph })
  }
  if (seconds.some((x) => x.throttlePct !== null)) {
    strips.push({ key: 'throttle', label: 'Throttle', unit: '%', max: 100, value: (x) => x.throttlePct })
  }
  if (strips.length === 0) return null

  const plotW = width - LEFT - RIGHT
  const x = (s: number) => LEFT + (1 - (end - s) / SPAN_S) * plotW
  const read = agoS === null ? null : pointAt(shown, end - agoS)
  const move = (e: PointerEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect()
    const at = ((e.clientX - rect.left) / rect.width) * width
    setAgoS(Math.min(SPAN_S, Math.max(0, (1 - (at - LEFT) / plotW) * SPAN_S)))
  }

  return (
    <div className="card" data-testid="last-minutes">
      <h2>Last 2 minutes{lastSeen && ' seen'}</h2>
      <div className="strips" ref={box}>
        {strips.map((strip) => {
          const y = (v: number) => PAD + PLOT_H - (Math.min(v, strip.max) / strip.max) * PLOT_H
          const v = read && strip.value(read)
          const newestV = strip.value(shown[shown.length - 1])
          return (
            <div key={strip.key} data-strip={strip.key}>
              <div className="strip-head">
                <span>{strip.label}</span>
                {read && (
                  <span className="num">
                    {v === null ? 'no value' : `${v.toFixed(strip.key === 'speed' ? 1 : 0)}${strip.unit}`}
                    <span className="muted"> {Math.round(end - read.s)} s earlier</span>
                  </span>
                )}
              </div>
              <svg width={width} height={PLOT_H + 2 * PAD} viewBox={`0 0 ${width} ${PLOT_H + 2 * PAD}`} role="img"
                aria-label={`${strip.label} over the last two minutes, ${lastSeen ? 'last' : 'now'} ${newestV === null ? 'unknown' : `${newestV.toFixed(0)}${strip.unit}`}`}
                onPointerMove={move} onPointerDown={move} onPointerLeave={() => setAgoS(null)}>
                {[0, strip.max / 2, strip.max].map((g) => (
                  <g key={g}>
                    <line x1={LEFT} x2={LEFT + plotW} y1={y(g)} y2={y(g)} stroke={C.BORDER} />
                    <text x={LEFT - 6} y={y(g) + 4} fill={C.MUTED} fontSize={11} textAnchor="end">{g}</text>
                  </g>
                ))}
                <path d={linePath(shown, strip.value, x, y)} fill="none" stroke={C.PRIMARY} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
                {read && <line x1={x(read.s)} x2={x(read.s)} y1={PAD} y2={PAD + PLOT_H} stroke={C.MUTED} />}
                {read && v !== null && <circle cx={x(read.s)} cy={y(v)} r={4.5} fill={C.CURSOR} stroke={C.BG} strokeWidth={2} />}
              </svg>
            </div>
          )
        })}
        <svg width={width} height={18} viewBox={`0 0 ${width} 18`} aria-hidden="true">
          {TICKS.map(([ago, label]) => (
            <text key={ago} x={x(end - ago)} y={12} fill={C.MUTED} fontSize={11}
              textAnchor={ago === 0 ? 'end' : ago === SPAN_S ? 'start' : 'middle'}>{label}</text>
          ))}
        </svg>
      </div>
      <div className="help">Scrolls left as data arrives. The whole timeline is on the drive's page once it's over.</div>
    </div>
  )
}
