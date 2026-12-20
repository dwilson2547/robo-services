import { useCallback, useEffect, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'

import { useViewer } from '../App'
import { ApiError, type AppTrack, type TrackSearch, addTracks, discoverTracks, listTracks } from '../api/client'
import { useResource } from '../api/useResource'
import { SignedOut } from '../auth/session'
import { Empty, ErrorState, Loading } from '../components/States'
import { Toast } from '../components/Toast'
import { TrackMap } from '../components/TrackMap'
import { TrackOutline } from '../components/TrackOutline'
import * as U from '../lib/units'

type Fix = { lat: number; lon: number }

/** Where the browser last said it was, this visit: the track list and a track's page measure from it. */
let lastFix: Fix | null = null

/** The browser's location, or why there isn't one, in words for the page. */
function locate(): Promise<Fix> {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) {
      reject(new Error("This browser can't share a location. Search by ZIP instead."))
      return
    }
    navigator.geolocation.getCurrentPosition(
      (p) => {
        lastFix = { lat: p.coords.latitude, lon: p.coords.longitude }
        resolve(lastFix)
      },
      (e) => reject(new Error(e.code === e.PERMISSION_DENIED
        ? "The browser didn't share your location. Allow it for this site, or search by ZIP."
        : "Couldn't get a location fix. Try again, or search by ZIP.")),
      { timeout: 15_000, maximumAge: 300_000 },
    )
  })
}

const away = (km: number | null, u: U.Units) => (km === null ? null : `${U.distance(km, u)} away`)
const describe = (e: unknown) => (e instanceof Error ? e.message : String(e))

/** Every track: by name, or nearest first once the browser shares where it is. */
export function TracksPage() {
  const { units } = useViewer()
  const navigate = useNavigate()
  const [near, setNear] = useState<Fix | null>(lastFix)
  const [locating, setLocating] = useState(false)
  const [locError, setLocError] = useState<string | null>(null)
  const tracks = useResource(() => listTracks(near), [near])

  useEffect(() => {
    document.title = 'Tracks · CANStream'
  }, [])

  const sortNear = () => {
    setLocating(true)
    setLocError(null)
    locate().then(
      (fix) => {
        setLocating(false)
        setNear(fix)
      },
      (e: unknown) => {
        setLocating(false)
        setLocError(describe(e))
      },
    )
  }

  return (
    <>
      <div className="page-head">
        <h1>Tracks</h1>
        <div className="filters">
          <div className="chips" role="group" aria-label="Order">
            <button className="chip" aria-pressed={near === null} onClick={() => setNear(null)}>By name</button>
            <button className="chip" aria-pressed={near !== null} onClick={sortNear} disabled={locating}>
              {locating ? 'Finding you…' : 'Nearest first'}
            </button>
          </div>
          <Link className="btn primary" to="/tracks/find">Find tracks</Link>
        </div>
      </div>
      {locError && <div className="banner" role="alert"><p>{locError}</p></div>}
      <div className="card">
        {tracks.status === 'loading' && <Loading what="tracks" />}
        {tracks.status === 'error' && <ErrorState title="Couldn't load the tracks" message={tracks.error.message} onRetry={tracks.reload} />}
        {tracks.status === 'ready' && tracks.data.length === 0 && (
          <Empty title="No tracks yet">
            <div>Find one to add it. <Link to="/tracks/find">Find tracks</Link></div>
          </Empty>
        )}
        {tracks.status === 'ready' && tracks.data.length > 0 && (
          <ul className="track-list">
            {tracks.data.map((t) => (
              <li key={t.id}>
                <button className="track-row" onClick={() => navigate(`/tracks/${t.id}`)}>
                  <TrackOutline geometry={t.geometry} />
                  <span>
                    <strong>{t.name}</strong>
                    <span className="sub">
                      {[away(t.distance_km, units), t.added_by_me ? 'added by you' : null,
                        t.has_start_line ? 'start line set' : 'no start line'].filter(Boolean).join(' · ')}
                    </span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </>
  )
}

const RADII_MI = [25, 50, 100]
const M_PER_MI = 1609.344

type Search =
  | { status: 'idle' }
  | { status: 'busy'; note: string }
  | { status: 'error'; message: string }
  | { status: 'done'; result: TrackSearch; radiusMi: number }

/** Search OpenStreetMap near you or a ZIP code, and add what it finds (the app's Find tracks). */
export function FindTracksPage() {
  const { units } = useViewer()
  const [byZip, setByZip] = useState(false)
  const [zip, setZip] = useState('')
  const [zipTouched, setZipTouched] = useState(false)
  const [radiusMi, setRadiusMi] = useState(25)
  const [search, setSearch] = useState<Search>({ status: 'idle' })
  const [added, setAdded] = useState<Record<number, 'adding' | 'added' | string>>({})
  const [toast, setToast] = useState<string | null>(null)

  useEffect(() => {
    document.title = 'Find tracks · CANStream'
  }, [])

  const zipError = byZip && zipTouched && zip.length !== 5 ? 'A 5-digit US ZIP code' : null
  const radiusLabel = (mi: number) => (units === 'imperial' ? `${mi} mi` : `${Math.trunc(mi * 1.609344)} km`)

  const run = useCallback(async () => {
    setAdded({})
    try {
      let where: Fix | { zip: string }
      if (byZip) {
        where = { zip }
      } else {
        setSearch({ status: 'busy', note: 'Finding your location…' })
        where = await locate()
      }
      setSearch({ status: 'busy', note: 'Searching OpenStreetMap (this takes about half a minute)…' })
      const result = await discoverTracks(where, Math.round(radiusMi * M_PER_MI))
      setSearch({ status: 'done', result, radiusMi })
    } catch (e) {
      if (e instanceof SignedOut) return
      setSearch({ status: 'error', message: describe(e) })
    }
  }, [byZip, zip, radiusMi])

  const add = (token: string, index: number, name: string) => {
    setAdded((a) => ({ ...a, [index]: 'adding' }))
    addTracks(token, [index]).then(
      (r) => {
        setAdded((a) => ({ ...a, [index]: 'added' }))
        setToast(r.ingested.length ? `Added ${name}` : `${name} is already a track`)
      },
      (e: unknown) => {
        if (e instanceof SignedOut) return
        // the server keeps a search for a while; after that it answers 410
        const message = e instanceof ApiError && e.status === 410 ? 'This search has expired. Search again to add it.' : describe(e)
        setAdded((a) => ({ ...a, [index]: message }))
      },
    )
  }

  const busy = search.status === 'busy'
  return (
    <>
      <div className="crumbs"><Link to="/tracks">Tracks</Link> /</div>
      <div className="page-head"><h1>Find tracks</h1></div>
      <form className="card find-form" noValidate onSubmit={(e) => {
        e.preventDefault()
        setZipTouched(true)
        if (!byZip || zip.length === 5) void run()
      }}>
        <div className="chips" role="group" aria-label="Search around">
          <button type="button" className="chip" aria-pressed={!byZip} onClick={() => setByZip(false)}>Near me</button>
          <button type="button" className="chip" aria-pressed={byZip} onClick={() => setByZip(true)}>By ZIP</button>
        </div>
        {byZip && (
          <div className="field">
            <label htmlFor="zip">US ZIP code</label>
            <input id="zip" value={zip} inputMode="numeric" autoComplete="postal-code" aria-invalid={Boolean(zipError)}
              aria-describedby={zipError ? 'zip-error' : undefined}
              onChange={(e) => setZip(e.target.value.replace(/\D/g, '').slice(0, 5))} onBlur={() => setZipTouched(true)} />
            {zipError && <div className="field-error" id="zip-error">{zipError}</div>}
          </div>
        )}
        <div className="chips" role="group" aria-label="Within">
          <span className="muted">Within</span>
          {RADII_MI.map((mi) => (
            <button type="button" key={mi} className="chip" aria-pressed={radiusMi === mi} onClick={() => setRadiusMi(mi)}>
              {radiusLabel(mi)}
            </button>
          ))}
        </div>
        <div>
          <button type="submit" className="btn primary" disabled={busy}>{busy ? 'Searching…' : 'Search'}</button>
        </div>
        {search.status === 'busy' && <div role="status"><span className="spinner" aria-hidden="true" /> {search.note}</div>}
        {search.status === 'error' && <div className="field-error" role="alert">{search.message}</div>}
      </form>

      {search.status === 'done' && (
        <div className="card">
          <h2>
            {search.result.candidates.length
              ? `${search.result.candidates.length} found around ${search.result.origin_label}`
              : `No tracks in OpenStreetMap within ${radiusLabel(search.radiusMi)} of ${search.result.origin_label}`}
          </h2>
          <ul className="track-list">
            {search.result.candidates.map((c) => {
              const state = c.already_imported ? 'added' : added[c.index]
              return (
                <li key={c.index} className="track-row">
                  <TrackOutline geometry={c.geometry} />
                  <span>
                    <strong>{c.name}</strong>
                    <span className="sub">{away(c.distance_km, units)}</span>
                    {state && state !== 'added' && state !== 'adding' && <span className="field-error">{state}</span>}
                  </span>
                  {state === 'added' ? (
                    <span className="pill good">Added</span>
                  ) : (
                    <button className="btn small" disabled={state === 'adding'} onClick={() => add(search.result.token, c.index, c.name)}>
                      {state === 'adding' ? 'Adding…' : 'Add'}
                    </button>
                  )}
                </li>
              )
            })}
          </ul>
        </div>
      )}
      {toast && <Toast message={toast} onDone={() => setToast(null)} />}
    </>
  )
}

/** One track: its outline and start line on the map, and what's known about it (the app's track screen). */
export function TrackPage() {
  const { units } = useViewer()
  const id = Number(useParams().id)
  const tracks = useResource(() => listTracks(lastFix), [])
  const track: AppTrack | undefined = tracks.status === 'ready' ? tracks.data.find((t) => t.id === id) : undefined

  useEffect(() => {
    document.title = `${track?.name ?? 'Track'} · CANStream`
  }, [track?.name])

  return (
    <>
      <div className="crumbs"><Link to="/tracks">Tracks</Link> /</div>
      {tracks.status === 'loading' && <Loading what="the track" />}
      {tracks.status === 'error' && <ErrorState title="Couldn't load the track" message={tracks.error.message} onRetry={tracks.reload} />}
      {tracks.status === 'ready' && !track && (
        <Empty title="No such track">
          <div><Link to="/tracks">Back to the tracks</Link></div>
        </Empty>
      )}
      {track && (
        <>
          <div className="page-head"><h1>{track.name}</h1></div>
          <div className="drive-grid">
            <div className="card"><TrackMap geometry={track.geometry} startLine={track.start_line} /></div>
            <div className="card">
              <dl className="lines">
                {track.distance_km !== null && <><dt>Distance</dt><dd>{away(track.distance_km, units)}</dd></>}
                <dt>Start line</dt>
                <dd>{track.has_start_line ? 'Set' : 'Not set: Mark start/finish in a race in the app sets one'}</dd>
                <dt>Source</dt>
                <dd>{track.source === 'osm' ? 'OpenStreetMap' : track.source}{track.added_by_me ? ', added by you' : ''}</dd>
              </dl>
            </div>
          </div>
        </>
      )}
    </>
  )
}
