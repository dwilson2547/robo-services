import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom'

import { useViewer } from '../App'
import { ApiError, type AppSession, type Whose, listSessions, listShares, listVehicles } from '../api/client'
import { useRecording } from '../api/useRecording'
import { useResource } from '../api/useResource'
import { SignedOut } from '../auth/session'
import { Combobox, type Option } from '../components/Combobox'
import { LiveNow } from '../components/LiveNow'
import { RoadBar } from '../components/RoadBar'
import { Empty, ErrorState, Loading } from '../components/States'
import { Toast } from '../components/Toast'
import { driveTitle, stateLabel } from '../lib/format'
import { audience, theirCar } from '../lib/sharing'
import { ROAD_BANDS } from '../lib/track'
import * as U from '../lib/units'

const PAGE = 30

type List =
  | { status: 'loading' }
  | { status: 'error'; error: ApiError }
  | { status: 'ready'; rows: AppSession[]; more: boolean; loadingMore: boolean; moreError: string | null }

const WHOSE: [Whose, string][] = [['all', 'All'], ['mine', 'Mine'], ['shared', 'Shared with me']]

/** Your drives and the ones shared with you, newest first, 30 at a time; optionally only yours or
 *  only theirs, and one car's. */
export function DrivesPage() {
  const { units } = useViewer()
  const navigate = useNavigate()
  const location = useLocation()
  const [params, setParams] = useSearchParams()
  const car = params.get('car') ? Number(params.get('car')) : null
  const whose: Whose = params.get('whose') === 'mine' ? 'mine' : params.get('whose') === 'shared' ? 'shared' : 'all'
  const filter = (next: { whose?: Whose; car?: number | null }) => {
    const w = next.whose ?? whose
    const c = next.car === undefined ? car : next.car
    setParams({ ...(w !== 'all' ? { whose: w } : {}), ...(c !== null ? { car: String(c) } : {}) })
  }
  const vehicles = useResource(listVehicles, [])
  const shares = useResource(listShares, [])
  const [list, setList] = useState<List>({ status: 'loading' })
  const [attempt, setAttempt] = useState(0)
  const navToast = (location.state as { toast?: string } | null)?.toast
  const [toast, setToast] = useState<string | null>(navToast ?? null)
  // which list is on screen: a page of older drives asked for before a car change or a retry
  // belongs to the old list and is dropped
  const listGen = useRef(0)

  useEffect(() => {
    document.title = 'Drives · CANStream'
  }, [])

  useEffect(() => {
    // the toast came with the navigation (a deleted drive); drop it from history so Back doesn't repeat it
    if (navToast) navigate(location.pathname + location.search, { replace: true })
  }, [navToast, location.pathname, location.search, navigate])

  useEffect(() => {
    const gen = ++listGen.current
    const live = () => listGen.current === gen
    setList({ status: 'loading' })
    listSessions({ limit: PAGE, offset: 0, vehicleId: car, whose }).then(
      (rows) => live() && setList({ status: 'ready', rows, more: rows.length === PAGE, loadingMore: false, moreError: null }),
      (e: unknown) => live() && !(e instanceof SignedOut) && setList({ status: 'error', error: e as ApiError }),
    )
  }, [car, whose, attempt])

  // a drive has started or ended while the list is up: the newest ones again, in place
  const { drives: live } = useRecording()
  const liveIds = live.map((d) => d.source_session).sort().join()
  const listedWith = useRef(liveIds)
  useEffect(() => {
    if (listedWith.current === liveIds) return
    listedWith.current = liveIds
    const gen = listGen.current
    listSessions({ limit: PAGE, offset: 0, vehicleId: car, whose }).then(
      (rows) => setList((l) => l.status === 'ready' && listGen.current === gen ? { ...l, ...withNewest(l, rows) } : l),
      () => {},  // the list on screen stays as it was
    )
  }, [liveIds, car, whose])

  const loadMore = useCallback(() => {
    if (list.status !== 'ready') return
    const gen = listGen.current
    setList({ ...list, loadingMore: true, moreError: null })
    listSessions({ limit: PAGE, offset: list.rows.length, vehicleId: car, whose }).then(
      (rows) => setList((l) => l.status === 'ready' && listGen.current === gen
        ? { status: 'ready', rows: [...l.rows, ...rows], more: rows.length === PAGE, loadingMore: false, moreError: null } : l),
      (e: unknown) => setList((l) => l.status === 'ready' && listGen.current === gen && !(e instanceof SignedOut)
        ? { ...l, loadingMore: false, moreError: (e as ApiError).message } : l),
    )
  }, [list, car, whose])

  // your cars, then the cars of drives shared with you ("Sam K.'s Miata") that you haven't hidden;
  // without the shares (they failed to load) the list is just yours
  const carOptions = useMemo<Option<number | null>[]>(() => {
    const theirs = new Map<number, string>()
    if (shares.status === 'ready') {
      for (const s of shares.data.with_me) {
        if (!s.hidden && s.vehicle_id !== null && s.vehicle_name !== null) theirs.set(s.vehicle_id, theirCar(s.owner, s.vehicle_name))
      }
    }
    return [
      { value: null, label: 'All cars' },
      ...(vehicles.status === 'ready' ? vehicles.data.map((v) => ({ value: v.id, label: v.name })) : []),
      ...[...theirs].map(([value, label]) => ({ value, label })).sort((a, b) => a.label.localeCompare(b.label)),
    ]
  }, [vehicles, shares])
  const carName = carOptions.find((o) => o.value === car)?.label
  const what = whose === 'shared' ? 'drives shared with you' : whose === 'mine' ? 'your drives' : 'drives'

  return (
    <>
      <LiveNow />
      <div className="page-head">
        <h1>Drives</h1>
        <div className="filters">
          <div className="chips" role="group" aria-label="Whose drives">
            {WHOSE.map(([w, label]) => (
              <button key={w} className="chip" aria-pressed={whose === w} onClick={() => filter({ whose: w })}>{label}</button>
            ))}
          </div>
          <Combobox<number | null>
            label="Car"
            options={carOptions}
            value={car}
            disabled={vehicles.status !== 'ready'}
            onChange={(v) => filter({ car: v })}
          />
        </div>
      </div>
      <div className="card">
        {list.status === 'loading' && <Loading what={what} />}
        {list.status === 'error' && (
          <ErrorState title={`Can't load ${what}`} message={list.error.message} onRetry={() => setAttempt((n) => n + 1)} />
        )}
        {list.status === 'ready' && list.rows.length === 0 && (car !== null ? (
          <Empty title={`No ${whose === 'all' ? 'drives' : what} in ${carName ?? 'this car'}`}>
            <button className="btn" onClick={() => filter({ car: null })}>Show all cars</button>
          </Empty>
        ) : whose === 'shared' ? (
          <Empty title="Nobody has shared a drive with you yet">
            When someone shares a drive or a car with you, its drives show up here.
          </Empty>
        ) : (
          <Empty title="No drives yet">Drives you record with the CANStream app show up here.</Empty>
        ))}
        {list.status === 'ready' && list.rows.length > 0 && (
          <>
            <table className="drives">
              <thead>
                <tr>
                  <th>When</th>
                  {whose !== 'mine' && <th>Driver</th>}
                  <th>Car</th>
                  <th className="right">Distance</th>
                  <th className="right">Moving</th>
                  <th className="right">Avg speed</th>
                  <th className="right">Top speed</th>
                  <th>Road</th>
                  <th>Data</th>
                  {whose !== 'shared' && <th>Shared with</th>}
                </tr>
              </thead>
              <tbody>
                {list.rows.map((d) => (
                  <DriveRow key={`${d.device_id}/${d.source_session}`} d={d} units={units} whose={whose} />
                ))}
              </tbody>
            </table>
            <div className="list-foot">
              {list.moreError && <span className="field-error" role="alert">{list.moreError}&nbsp;</span>}
              {list.more ? (
                <button className="btn" onClick={loadMore} disabled={list.loadingMore}>
                  {list.loadingMore ? 'Loading…' : list.moreError ? 'Try again' : 'Load older drives'}
                </button>
              ) : (
                <span>
                  That's every {whose === 'shared' ? 'drive shared with you' : whose === 'mine' ? 'drive of yours' : 'drive'}
                  {car !== null ? ` in ${carName ?? 'this car'}` : ''}.
                </span>
              )}
            </div>
          </>
        )}
      </div>
      {toast && <Toast message={toast} onDone={() => setToast(null)} />}
    </>
  )
}

/** The list with its first page as it is now; what was loaded after that page's last drive stays.
 *  A drive that is gone (deleted, no longer shared) goes from the list too. */
function withNewest(list: { rows: AppSession[]; more: boolean }, page: AppSession[]): { rows: AppSession[]; more: boolean } {
  if (page.length < PAGE) return { rows: page, more: false }
  const last = page[page.length - 1]
  const at = list.rows.findIndex((d) => d.device_id === last.device_id && d.source_session === last.source_session)
  return at < 0 ? { rows: page, more: true } : { rows: [...page, ...list.rows.slice(at + 1)], more: list.more }
}

function DriveRow({ d, units, whose }: { d: AppSession; units: U.Units; whose: Whose }) {
  const navigate = useNavigate()
  const href = `/drives/${encodeURIComponent(d.source_session)}`
  const s = d.summary
  const pill = stateLabel(d.state, d.completeness_pct)
  const road = s?.road
  return (
    <tr onClick={() => navigate(href)}>
      <td>
        <Link to={href} onClick={(e) => e.stopPropagation()}>
          {driveTitle(d.started_at, d.source_session)}
        </Link>
      </td>
      {whose !== 'mine' && <Cell label="Driver">{d.owner ? d.owner.name : <span className="muted">You</span>}</Cell>}
      <Cell label="Car">{d.vehicle_name ?? <span className="muted">No car</span>}</Cell>
      <Cell label="Distance" num>{s?.distance_km != null && U.distance(s.distance_km, units)}</Cell>
      <Cell label="Moving" num>{s?.moving_s != null && U.duration(s.moving_s)}</Cell>
      <Cell label="Avg speed" num>{s?.avg_moving_kph != null && U.speed(s.avg_moving_kph, units)}</Cell>
      <Cell label="Top speed" num>{s?.max_kph != null && U.speed(s.max_kph, units)}</Cell>
      <Cell label="Road">
        {road && road.rated_km > 0
          && <RoadBar kmByLevel={ROAD_BANDS.map((_, i) => road.km_by_level[String(i + 1)] ?? 0)} ratedKm={road.rated_km} />}
      </Cell>
      <Cell label="Data">
        <span className={`pill ${pill.tone}`}>{pill.text}</span>
        {!s && d.state !== 'open' && (d.completeness_pct ?? 100) > 0 && <span className="muted"> · no summary yet</span>}
      </Cell>
      {whose !== 'shared' && <Cell label="Shared with">{!d.owner && audience(d.shared_with)}</Cell>}
    </tr>
  )
}

/** One value of a drive: a dash when there is none. On a phone the row is a card, where the label
 *  shows beside the value and an empty one is left out. */
function Cell({ label, num, children }: { label: string; num?: boolean; children: ReactNode }) {
  const empty = !children
  return (
    <td data-label={label} className={[num && 'right num', empty && 'none'].filter(Boolean).join(' ') || undefined}>
      {empty ? <span className="muted">–</span> : children}
    </td>
  )
}
