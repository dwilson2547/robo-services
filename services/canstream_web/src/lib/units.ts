// How every number on screen is shown, as the app's Units.kt does it. The pipeline is metric;
// this is display only. Imperial unless the user picks metric in Settings; kept in this browser.

export type Units = 'imperial' | 'metric'

export const KM_PER_MI = 1.609344
const PSI_PER_KPA = 0.1450377
const KEY = 'canstream.units'

export function getUnits(): Units {
  return localStorage.getItem(KEY) === 'metric' ? 'metric' : 'imperial'
}

export function saveUnits(u: Units): void {
  localStorage.setItem(KEY, u)
}

const f1 = (x: number) => x.toFixed(1)
const f2 = (x: number) => x.toFixed(2)

export function distance(km: number, u: Units): string {
  return u === 'imperial' ? `${f2(km / KM_PER_MI)} mi` : `${f2(km)} km`
}

export function speed(kph: number, u: Units): string {
  return `${f1(speedIn(kph, u))} ${speedUnit(u)}`
}

/** A speed as a number in the viewer's unit, for places that state the unit once (a chart axis). */
export function speedIn(kph: number, u: Units): number {
  return u === 'imperial' ? kph / KM_PER_MI : kph
}

export function speedUnit(u: Units): string {
  return u === 'imperial' ? 'mph' : 'km/h'
}

export function temperatureValue(c: number, u: Units): string {
  return String(Math.round(u === 'imperial' ? (c * 9) / 5 + 32 : c))
}

export function temperature(c: number, u: Units): string {
  return `${temperatureValue(c, u)} ${u === 'imperial' ? '°F' : '°C'}`
}

export function pressure(kpa: number, u: Units): string {
  return u === 'imperial' ? `${f1(kpa * PSI_PER_KPA)} psi` : `${Math.round(kpa)} kPa`
}

/** "1h05m", "9m41s", "42s": DriveSummary.duration. */
export function duration(seconds: number): string {
  const s = Math.round(seconds)
  if (s >= 3600) return `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m`
  if (s >= 60) return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`
  return `${s}s`
}

export function g(x: number): string {
  return `${x.toFixed(2)} g`
}

/** A road scale as typed: up to 3 decimals, no trailing zeros ("2.4", "1.125"). */
export function scaleText(x: number): string {
  return String(Number(x.toFixed(3)))
}
