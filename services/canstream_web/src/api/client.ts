// The registry's app API (/api/app, the phone app's API), called with the user's access token.
// Same origin: the canstream.danwils.com ingress sends /api/app to the registry.

import { SignedOut, SignInUnavailable, accessToken } from '../auth/session'
import type { RoadScale } from '../lib/roadScale'
import type { SummaryResponse } from '../lib/summary'
import type { TrackResponse } from '../lib/track'

export class ApiError extends Error {
  /** A refused save's (422) reasons by the field they name, for showing at that field. */
  fields: Record<string, string>

  constructor(public status: number, message: string, fields: Record<string, string> = {}) {
    super(message)
    this.fields = fields
  }
}

/** FastAPI's 422: a list of {loc: ['body', field, ...], msg}; anything else has no fields. */
function fieldErrors(detail: unknown): Record<string, string> {
  if (!Array.isArray(detail)) return {}
  const out: Record<string, string> = {}
  for (const d of detail as { loc?: unknown[]; msg?: unknown }[]) {
    const field = Array.isArray(d.loc) && d.loc[0] === 'body' ? d.loc[1] : undefined
    if (typeof field === 'string' && typeof d.msg === 'string' && !out[field]) {
      out[field] = d.msg.replace(/^Value error, /, '')
    }
  }
  return out
}

/** Called once a call finds the sign-in has ended; the app sends the user to sign in again. */
let onSignedOut: () => void = () => {}
export function setSignedOutHandler(handler: () => void): void {
  onSignedOut = handler
}

const UNREACHABLE = "Can't reach the server. Check the connection and try again."

/** One call with the user's sign-in; throws an ApiError unless the server took it. */
export async function request(path: string, init: RequestInit = {}): Promise<Response> {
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
    let fields: Record<string, string> = {}
    try {
      const body = (await res.json()) as { detail?: unknown }
      if (typeof body.detail === 'string') detail = body.detail
      fields = fieldErrors(body.detail)
    } catch {
      // not JSON (a proxy's error page): the status says enough
    }
    detail ||= Object.entries(fields).map(([f, m]) => `${f}: ${m}`).join('; ')
    throw new ApiError(res.status,
      detail || (res.status >= 500 ? `The server answered ${res.status}. Try again shortly.` : `Request failed (${res.status})`), fields)
  }
  return res
}

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await request(path, init)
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

/** Someone who has signed in, as others see them; email null when the sign-in service never shared one. */
export interface Person {
  id: number
  name: string
  email: string | null
}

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
  /** whose drive it is, when it isn't yours (someone shared it with you) */
  owner: Person | null
  /** on your own drives: who an active share lets see it */
  shared_with: Person[]
  /** when its phone last sent something; null before anything arrived */
  last_heard_at: string | null
  /** on your own drives: who else has the live view open right now, by name */
  watching: string[]
}

/** Your drives, the ones shared with you, or both. */
export type Whose = 'all' | 'mine' | 'shared'

/** A car as the registry takes it (VehicleIn): every field, so a save never drops one. */
export interface VehicleIn {
  name: string
  year: number | null
  make: string | null
  model: string | null
  can_filter: number[]
  dbc_id: number | null
  notes: string | null
}

export interface Vehicle extends VehicleIn {
  id: number
  created_at: string
  updated_at: string
}

export interface DbcChoice {
  id: number
  name: string
  notes: string | null
}

/** A track as the registry lists it (AppTrackOut); geometry and start_line are GeoJSON. */
export interface AppTrack {
  id: number
  name: string
  source: string
  center: [number, number] | null
  distance_km: number | null
  has_start_line: boolean
  added_by_me: boolean
  geometry: unknown
  start_line: unknown
}

export interface TrackCandidate {
  index: number
  name: string
  geometry_type: string
  center: [number, number] | null
  distance_km: number | null
  already_imported: boolean
  geometry: unknown
}

export interface TrackSearch {
  token: string
  origin: [number, number]
  origin_label: string
  candidates: TrackCandidate[]
}

/** One of your devices (AppDeviceOut); upload_key_at null: it holds no upload key. */
export interface AppDevice {
  device_id: string
  display_name: string
  last_seen_at: string | null
  upload_key_at: string | null
}

const enc = encodeURIComponent

export const getMe = () => api<Me>('/me')
export const listVehicles = () => api<Vehicle[]>('/vehicles')
export function listSessions(opts: { limit: number; offset: number; vehicleId?: number | null; whose?: Whose; recording?: boolean }) {
  const q = new URLSearchParams({ limit: String(opts.limit), offset: String(opts.offset), whose: opts.whose ?? 'mine' })
  if (opts.vehicleId != null) q.set('vehicle_id', String(opts.vehicleId))
  if (opts.recording) q.set('recording', 'true')
  return api<AppSession[]>(`/sessions?${q}`)
}
export const getSession = (id: string) => api<AppSession>(`/sessions/${enc(id)}`)
export const getSummary = (id: string) => api<SummaryResponse>(`/sessions/${enc(id)}/summary`)
export const getTrack = (id: string) => api<TrackResponse>(`/sessions/${enc(id)}/track`)
/** The drive as it is recorded, as server-sent events (lib/live.ts reads them). */
export const openLive = (id: string, signal: AbortSignal) => request(`/sessions/${enc(id)}/live`, { signal, cache: 'no-store' })
export const deleteSession = (id: string) => api<void>(`/sessions/${enc(id)}`, { method: 'DELETE' })

const send = (method: string, body: unknown): RequestInit =>
  ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })

export const createVehicle = (v: VehicleIn) => api<Vehicle>('/vehicles', send('POST', v))
export const updateVehicle = (id: number, v: VehicleIn) => api<Vehicle>(`/vehicles/${id}`, send('PUT', v))
export const deleteVehicle = (id: number) => api<void>(`/vehicles/${id}`, { method: 'DELETE' })
export const listDbcs = () => api<DbcChoice[]>('/dbcs')

/** Each road-scale call answers with all of the car's entries, oldest first. */
export const listRoadScales = (carId: number) => api<RoadScale[]>(`/vehicles/${carId}/road-scales`)
export const setRoadScale = (carId: number, entry: Omit<RoadScale, 'id'>) =>
  api<RoadScale[]>(`/vehicles/${carId}/road-scales`, send('POST', entry))
export const deleteRoadScale = (carId: number, scaleId: number) =>
  api<RoadScale[]>(`/vehicles/${carId}/road-scales/${scaleId}`, { method: 'DELETE' })

/** Every track: nearest first from `near`, else by name. */
export function listTracks(near?: { lat: number; lon: number } | null) {
  return api<AppTrack[]>(near ? `/tracks?${new URLSearchParams({ lat: String(near.lat), lon: String(near.lon) })}` : '/tracks')
}
export const discoverTracks = (where: { lat: number; lon: number } | { zip: string }, radiusM: number) =>
  api<TrackSearch>('/tracks/discover', send('POST', { ...where, radius_m: radiusM }))
export const addTracks = (token: string, indices: number[]) =>
  api<{ ingested: AppTrack[]; skipped: unknown[] }>('/tracks/ingest', send('POST', { token, selected_indices: indices }))

export const listDevices = () => api<AppDevice[]>('/devices')
export const revokeUploadKey = (deviceId: string) => api<void>(`/devices/${enc(deviceId)}/upload-key`, { method: 'DELETE' })

/** A drive, or every drive of a car, that its owner lets one person see (view only). */
export interface Share {
  id: number
  kind: 'drive' | 'car'
  /** a drive share's drive, and when it started */
  source_session: string | null
  started_at: string | null
  /** the car: a car share's, or a drive share's drive's (null: the drive has none) */
  vehicle_id: number | null
  vehicle_name: string | null
  owner: Person
  grantee: Person
  include_live: boolean
  /** null: until removed */
  ends_at: string | null
  created_at: string
  /** false: past its end (only your own ended shares are listed) */
  active: boolean
  /** hidden from the person's own lists; the drive still opens */
  hidden: boolean
  /** a drive still recording, shared without live view: the person can open it once it is over */
  waiting: boolean
}

/** What you share (ended shares too, until removed) and what others share with you (active only). */
export interface Shares {
  by_me: Share[]
  with_me: Share[]
}

/** A drive (source_session) or a car (vehicle_id), never both. */
export interface ShareIn {
  source_session?: string
  vehicle_id?: number
  grantee_ids: number[]
  include_live: boolean
  ends_at: string | null
}

export interface ZoneIn {
  name: string
  lat: number
  lon: number
  radius_m: number
}

/** A privacy zone: inside it, nobody you share with sees your route, its moments or its road. */
export interface Zone extends ZoneIn {
  id: number
  created_at: string
  updated_at: string
}

export const findPeople = (q: string) => api<Person[]>(`/people?${new URLSearchParams({ q })}`)
export const listShares = () => api<Shares>('/shares')
export const createShares = (s: ShareIn) => api<Share[]>('/shares', send('POST', s))
export const updateShare = (id: number, s: { include_live: boolean; ends_at: string | null }) =>
  api<Share>(`/shares/${id}`, send('PUT', s))
export const removeShare = (id: number) => api<void>(`/shares/${id}`, { method: 'DELETE' })
export const setShareHidden = (id: number, hidden: boolean) => api<Share>(`/shares/${id}/hidden`, send('PUT', { hidden }))

export const listZones = () => api<Zone[]>('/zones')
export const createZone = (z: ZoneIn) => api<Zone>('/zones', send('POST', z))
export const updateZone = (id: number, z: ZoneIn) => api<Zone>(`/zones/${id}`, send('PUT', z))
export const deleteZone = (id: number) => api<void>(`/zones/${id}`, { method: 'DELETE' })
