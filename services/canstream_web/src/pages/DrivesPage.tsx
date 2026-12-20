import { useCallback, useEffect, useMemo, useState } from 'react'
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom'

import { useViewer } from '../App'
import { ApiError, type AppSession, listSessions, listVehicles } from '../api/client'
import { useResource } from '../api/useResource'
import { SignedOut } from '../auth/session'
import { Combobox, type Option } from '../components/Combobox'
import { RoadBar } from '../components/RoadBar'
import { Empty, ErrorState, Loading } from '../components/States'
import { Toast } from '../components/Toast'
import { driveTitle, stateLabel } from '../lib/format'
import * as U from '../lib/units'

const PAGE = 30

type List =
  | { status: 'loading' }
  | { status: 'error'; error: ApiError }
  | { status: 'ready'; rows: AppSession[]; more: boolean; loadingMore: boolean; moreError: string | null }

/** Your drives, newest first, 30 at a time, optionally one car's. */
export function DrivesPage() {
  const { units } = useViewer()
  const navigate = useNavigate()
  const location = useLocation()
  const [params, setParams] = useSearchParams()
  const car = params.get('car') ? Number(params.get('car')) : null
  const vehicles = useResource(listVehicles, [])
  const [list, setList] = useState<List>({ status: 'loading' })
  const [attempt, setAttempt] = useState(0)
  const [toast, setToast] = useState<string | null>((location.state as { toast?: string } | null)?.toast ?? null)

  useEffect(() => {
    document.title = 'Drives · CANStream'
  }, [])

  useEffect(() => {
    // the toast came with the navigation (a deleted drive); drop it from history so Back doesn't repeat it
    if ((location.state as { toast?: string } | null)?.toast) navigate(location.pathname + location.search, { replace: true })
  }, [location.state, location.pathname, location.search, navigate])

  useEffect(() => {
    let live = true
    setList({ status: 'loading' })
    listSessions({ limit: PAGE, offset: 0, vehicleId: car }).then(
      (rows) => live && setList({ status: 'ready', rows, more: rows.length === PAGE, loadingMore: false, moreError: null }),
      (e: unknown) => live && !(e instanceof SignedOut) && setList({ status: 'error', error: e as ApiError }),
    )
    return () => {
      live = false
    }
  }, [car, attempt])

  const loadMore = useCallback(() => {
    if (list.status !== 'ready') return
    setList({ ...list, loadingMore: true, moreError: null })
    listSessions({ limit: PAGE, offset: list.rows.length, vehicleId: car }).then(
      (rows) => setList((l) => l.status === 'ready'
        ? { status: 'ready', rows: [...l.rows, ...rows], more: rows.length === PAGE, loadingMore: false, moreError: null } : l),
      (e: unknown) => setList((l) => l.status === 'ready' && !(e instanceof SignedOut)
        ? { ...l, loadingMore: false, moreError: (e as ApiError).message } : l),
    )
  }, [list, car])

  const carOptions = useMemo<Option<number | null>[]>(() => [
    { value: null, label: 'All cars' },
    ...(vehicles.status === 'ready' ? vehicles.data.map((v) => ({ value: v.id, label: v.name })) : []),
  ], [vehicles])
  const carName = carOptions.find((o) => o.value === car)?.label

  return (
    <>
      <div className="page-head">
        <h1>Drives</h1>
        <div className="filters">
          <Combobox<number | null>
            label="Car"
            options={carOptions}
            value={car}
            disabled={vehicles.status !== 'ready'}
            onChange={(v) => setParams(v === null ? {} : { car: String(v) })}
          />
        </div>
      </div>
      <div className="card">
        {list.status === 'loading' && <Loading what="your drives" />}
        {list.status === 'error' && (
          <ErrorState title="Can't load your drives" message={list.error.message} onRetry={() => setAttempt((n) => n + 1)} />
        )}
        {list.status === 'ready' && list.rows.length === 0 && (car === null ? (
          <Empty title="No drives yet">Drives you record with the CANStream app show up here.</Empty>
        ) : (
          <Empty title={`No drives in ${carName ?? 'this car'}`}>
            <button className="btn" onClick={() => setParams({})}>Show all cars</button>
          </Empty>
        ))}
        {list.status === 'ready' && list.rows.length > 0 && (
          <>
            <table className="drives">
              <thead>
                <tr>
                  <th>When</th>
                  <th>Car</th>
                  <th className="right">Distance</th>
                  <th className="right">Moving</th>
                  <th className="right">Avg speed</th>
                  <th className="right">Top speed</th>
                  <th>Road</th>
                  <th>Data</th>
                </tr>
              </thead>
              <tbody>
                {list.rows.map((d) => <DriveRow key={`${d.device_id}/${d.source_session}`} d={d} units={units}
                  onOpen={() => navigate(`/drives/${encodeURIComponent(d.source_session)}`)} />)}
              </tbody>
            </table>
            <div className="list-foot">
              {list.moreError && <span className="field-error" role="alert">{list.moreError}&nbsp;</span>}
              {list.more ? (
                <button className="btn" onClick={loadMore} disabled={list.loadingMore}>
                  {list.loadingMore ? 'Loading…' : list.moreError ? 'Try again' : 'Load older drives'}
                </button>
              ) : (
                <span>That's every drive{car !== null ? ` in ${carName ?? 'this car'}` : ''}.</span>
              )}
            </div>
          </>
        )}
      </div>
      {toast && <Toast message={toast} onDone={() => setToast(null)} />}
    </>
  )
}

function DriveRow({ d, units, onOpen }: { d: AppSession; units: U.Units; onOpen: () => void }) {
  const s = d.summary
  const pill = stateLabel(d.state, d.completeness_pct)
  const road = s?.road
  const dash = <span className="muted">–</span>
  return (
    <tr onClick={onOpen}>
      <td>
        <Link to={`/drives/${encodeURIComponent(d.source_session)}`} onClick={(e) => e.stopPropagation()}>
          {driveTitle(d.started_at, d.source_session)}
        </Link>
      </td>
      <td>{d.vehicle_name ?? <span className="muted">No car</span>}</td>
      <td className="right num">{s?.distance_km != null ? U.distance(s.distance_km, units) : dash}</td>
      <td className="right num">{s?.moving_s != null ? U.duration(s.moving_s) : dash}</td>
      <td className="right num">{s?.avg_moving_kph != null ? U.speed(s.avg_moving_kph, units) : dash}</td>
      <td className="right num">{s?.max_kph != null ? U.speed(s.max_kph, units) : dash}</td>
      <td>
        {road && road.rated_km > 0
          ? <RoadBar kmByLevel={[1, 2, 3, 4, 5].map((l) => road.km_by_level[String(l)] ?? 0)} ratedKm={road.rated_km} />
          : dash}
      </td>
      <td>
        <span className={`pill ${pill.tone}`}>{pill.text}</span>
        {!s && d.state !== 'open' && (d.completeness_pct ?? 100) > 0 && <span className="muted"> · no summary yet</span>}
      </td>
    </tr>
  )
}
