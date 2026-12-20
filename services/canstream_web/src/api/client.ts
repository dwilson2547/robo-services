// The registry's app API (/api/app, the phone app's API), called with the user's access token.
// Same origin: the canstream.danwils.com ingress sends /api/app to the registry.

import { SignedOut, SignInUnavailable, accessToken } from '../auth/session'
import type { SummaryResponse } from '../lib/summary'
import type { TrackResponse } from '../lib/track'

export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message)
  }
}

/** Called once a call finds the sign-in has ended; the app sends the user to sign in again. */
let onSignedOut: () => void = () => {}
export function setSignedOutHandler(handler: () => void): void {
  onSignedOut = handler
}

const UNREACHABLE = "Can't reach the server. Check the connection and try again."

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const call = async (token: string) =>
    fetch(`/api/app${path}`, { ...init, headers: { ...init.headers, Authorization: `Bearer ${token}` } })
  let res: Response
  try {
    res = await call(await accessToken())
    // refused although our clock says it's current: refresh once and try again
    if (res.status === 401) res = await call(await accessToken(true))
  } catch (e) {
    if (e instanceof SignedOut) {
      onSignedOut()
      throw e
    }
    if (e instanceof SignInUnavailable) throw new ApiError(0, e.message)
    throw new ApiError(0, UNREACHABLE)
  }
  if (res.status === 401) {
    onSignedOut()
    throw new SignedOut()
  }
  if (!res.ok) {
    let detail = ''
    try {
      const body = (await res.json()) as { detail?: unknown }
      if (typeof body.detail === 'string') detail = body.detail
    } catch {
      // not JSON (a proxy's error page): the status says enough
    }
    throw new ApiError(res.status, detail || (res.status >= 500 ? `The server answered ${res.status}. Try again shortly.` : `Request failed (${res.status})`))
  }
  if (res.status === 204) return undefined as T
  return (await res.json()) as T
}

export interface Me {
  id: number
  name: string
  email: string
}

export interface RoadHeadline {
  rated_km: number
  km_by_level: Record<string, number>
}

export interface SessionHeadline {
  distance_km: number | null
  duration_s: number | null
  moving_s: number | null
  avg_moving_kph: number | null
  max_kph: number | null
  road?: RoadHeadline | null
}

/** open: frames still arriving; unterminated: no end and nothing heard for 30 min;
 *  complete / incomplete: ended, with every frame or some missing. */
export type SessionState = 'open' | 'unterminated' | 'complete' | 'incomplete'

export interface AppSession {
  source_session: string
  device_id: string
  mode: string | null
  started_at: string | null
  ended_at: string | null
  state: SessionState
  completeness_pct: number | null
  vehicle_id: number | null
  vehicle_name: string | null
  summary: SessionHeadline | null
}

export interface Vehicle {
  id: number
  name: string
  year: number | null
  make: string | null
  model: string | null
}

const enc = encodeURIComponent

export const getMe = () => api<Me>('/me')
export const listVehicles = () => api<Vehicle[]>('/vehicles')
export function listSessions(opts: { limit: number; offset: number; vehicleId?: number | null }) {
  const q = new URLSearchParams({ limit: String(opts.limit), offset: String(opts.offset) })
  if (opts.vehicleId != null) q.set('vehicle_id', String(opts.vehicleId))
  return api<AppSession[]>(`/sessions?${q}`)
}
export const getSession = (id: string) => api<AppSession>(`/sessions/${enc(id)}`)
export const getSummary = (id: string) => api<SummaryResponse>(`/sessions/${enc(id)}/summary`)
export const getTrack = (id: string) => api<TrackResponse>(`/sessions/${enc(id)}/track`)
export const deleteSession = (id: string) => api<void>(`/sessions/${enc(id)}`, { method: 'DELETE' })
