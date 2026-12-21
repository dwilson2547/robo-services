// The live view's cards beside the map: what the car is doing in the newest second. Each shows
// only what this car gives.

import type { CSSProperties } from 'react'

import { type Second, dongleHeard, lastSeconds, newest, peakG } from '../lib/live'
import { NO_VALUE, ROAD_BANDS, band, gScale } from '../lib/track'
import { RATED_FROM_KPH, type Hit } from '../lib/summary'
import * as U from '../lib/units'
import { GgPlot } from './GgPlot'
import { type Line, Lines } from './Lines'

/** "D3" in Drive, "P" and the like from the selector, "3" for a car that only gives the gear. */
export function gearText(x: Pick<Second, 'gear' | 'prndl'>): string | null {
  if (x.prndl !== null && x.prndl !== 'D') return x.prndl
  const gear = x.gear !== null && x.gear >= 1 ? String(Math.trunc(x.gear)) : ''
  return `${x.prndl ?? ''}${gear}` || null
}

/** A reading with its bar; `share` of the bar is filled, 0 to 1. */
function Meter({ label, text, share }: { label: string; text: string; share: number | null }) {
  return (
    <div className="meter">
      <span className="muted">{label}</span>
      <span className="num">{text}</span>
      <span className="bar" aria-hidden="true">
        <span style={{ width: `${Math.min(1, Math.max(0, share ?? 0)) * 100}%` }} />
      </span>
    </div>
  )
}

/** The rev bar's end: a usual redline, or further for an engine that has been past it. */
const RPM_FULL = 6000
/** The brake bar's end, kPa: well into "hard" (track.ts BRAKE_BANDS). */
const BRAKE_FULL_KPA = 200
/** The coolant bar's ends, as a car's own gauge: cold and hot. */
const COLD_C = 40
const HOT_C = 120

export function NowCard({ seconds, units }: { seconds: Second[]; units: U.Units }) {
  const ever = (value: (x: Second) => unknown) => seconds.some((x) => value(x) !== null)
  const kph = newest(seconds, (x) => x.kph)
  const rpm = newest(seconds, (x) => x.rpm)
  const throttle = newest(seconds, (x) => x.throttlePct)
  const coolant = newest(seconds, (x) => x.coolantC)
  const braking = newest(seconds, (x) => (x.brakeKpa !== null || x.brakeOn !== null ? x : null))
  const brake = braking && band('brake', braking, units)
  const kpa = braking?.brakeKpa ?? null
  const gear = newest(seconds, gearText)
  const none = '–'
  return (
    <div className="card" data-testid="now-card">
      <div className="speed">
        <span className="v num">{kph === null ? none : Math.round(U.speedIn(kph, units))}</span>
        <span className="muted">{U.speedUnit(units)}</span>
        {ever(gearText) && <span className="gear num" title="Gear">{gear ?? none}</span>}
      </div>
      {ever((x) => x.rpm) && (
        <Meter label="RPM" text={rpm === null ? none : Math.trunc(rpm).toLocaleString()}
          share={rpm === null ? null : rpm / seconds.reduce((m, x) => Math.max(m, x.rpm ?? 0), RPM_FULL)} />
      )}
      {ever((x) => x.throttlePct) && (
        <Meter label="Throttle" text={throttle === null ? none : `${Math.trunc(throttle)}%`} share={throttle === null ? null : throttle / 100} />
      )}
      {ever((x) => x.brakeKpa ?? x.brakeOn) && (
        <Meter label="Brake" text={!brake ? none : kpa === null || brake.label === 'off' ? brake.label : `${U.pressure(kpa, units)}, ${brake.label}`}
          share={kpa === null ? Number(braking?.brakeOn ?? false) : brake?.label === 'off' ? 0 : kpa / BRAKE_FULL_KPA} />
      )}
      {ever((x) => x.coolantC) && (
        <Meter label="Coolant" text={coolant === null ? none : U.temperature(coolant, units)}
          share={coolant === null ? null : (coolant - COLD_C) / (HOT_C - COLD_C)} />
      )}
    </div>
  )
}

/** How long the g-meter's tail is, in seconds. */
const TAIL_S = 10

export function GMeterCard({ seconds }: { seconds: Second[] }) {
  const peak = peakG(seconds)
  if (peak === null) return null
  // speeding up and slowing are worked out from the seconds either side, so the newest one has only sideways
  const both = newest(seconds, (x) => (x.lonG !== null && x.latG !== null ? x : null))
  const g = both ?? newest(seconds, (x) => (x.lonG !== null || x.latG !== null ? x : null))
  const side = g?.latG ?? null
  const along = g?.lonG ?? null
  const rows: Line[] = []
  if (seconds.some((x) => x.latG !== null)) {
    rows.push(['side', 'Sideways', side === null ? '–' : `${U.g(Math.abs(side))} ${side < 0 ? 'left' : 'right'}`])
  }
  if (seconds.some((x) => x.lonG !== null)) {
    rows.push(['along', 'Along', along === null ? '–' : `${U.g(Math.abs(along))} ${along < 0 ? 'slowing' : 'speeding up'}`])
  }
  rows.push(['peak', 'Peak so far', U.g(peak)])
  return (
    <div className="card" data-testid="gmeter-card">
      <h2>G-force</h2>
      {seconds.some((x) => x.lonG !== null && x.latG !== null) && (
        <GgPlot points={lastSeconds(seconds, TAIL_S)} cursor={both} trail reach={gScale(seconds)} />
      )}
      <Lines numeric rows={rows} style={{ marginTop: 8 }} />
    </div>
  )
}

export function RoadHereCard({ seconds, hits, units }: { seconds: Second[]; hits: Hit[]; units: U.Units }) {
  if (!seconds.some((x) => x.imuSamples || x.road !== null)) return null
  const level = newest(seconds, (x) => x.road)
  const road = level === null ? null : ROAD_BANDS[level - 1]
  return (
    <div className="card" data-testid="road-here-card">
      <h2>Road here</h2>
      <div className="road-here">
        <span className="swatch" style={{ '--c': (road ?? NO_VALUE).color } as CSSProperties} />
        <div>
          <strong>{road ? road.label : 'Not rated'}</strong>
          <span className="sub">
            {road ? `${level} of ${ROAD_BANDS.length}` : `rated from ${U.speed(RATED_FROM_KPH, units)} up`}
            {' · '}{hits.length} {hits.length === 1 ? 'hit' : 'hits'} so far
          </span>
        </div>
      </div>
    </div>
  )
}

/** The way from the car to here. `quietS`: since the last second arrived; `behindS`: how old the newest one is. */
export function LinkCard({ seconds, quietS, behindS, isQuiet }: {
  seconds: Second[]
  quietS: number | null
  behindS: number | null
  isQuiet: boolean
}) {
  const rows: Line[] = [
    ['dongle', 'Dongle to phone', isQuiet || seconds.length === 0 ? '–' : dongleHeard(seconds) ? 'Connected' : 'Nothing from the dongle'],
    ['phone', 'Phone to server', quietS === null ? 'Nothing yet' : isQuiet ? `Nothing for ${U.duration(quietS)}` : 'Sending'],
    ['behind', 'Behind the car', behindS === null ? '–' : `about ${U.duration(behindS)}`],
  ]
  return (
    <div className="card" data-testid="link-card">
      <h2>Link</h2>
      <Lines rows={rows} />
    </div>
  )
}
