import { type CSSProperties, Fragment, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'

import { useViewer } from '../App'
import { ApiError, type AppSession, type Person, deleteSession, getSession, getSummary, getTrack } from '../api/client'
import { type Resource, useResource } from '../api/useResource'
import { SignedOut } from '../auth/session'
import { ConfirmDialog } from '../components/ConfirmDialog'
import { GgPlot } from '../components/GgPlot'
import { RoadBar } from '../components/RoadBar'
import { RouteMap } from '../components/RouteMap'
import { ShareDialog } from '../components/ShareDialog'
import { Empty, ErrorState, Loading } from '../components/States'
import { Timeline } from '../components/Timeline'
import { driveTitle, stateLabel } from '../lib/format'
import { audience, driveOf } from '../lib/sharing'
import { type Moment, type MomentKind, momentColor, momentDetail, momentTitle, moments as momentsOf } from '../lib/moments'
import { type DriveSummary, RATED_FROM_KPH, lines, parseSummary, roadShares, roadText, tiles } from '../lib/summary'
import {
  COLOR_BY, type ColorBy, type Point, ROAD_BANDS, band, brakeText, gText, has, legend, parseTrack, pointAt, roadText as pointRoadText,
} from '../lib/track'
import * as U from '../lib/units'

const NO_POINTS: Point[] = []
const NO_MOMENTS: Moment[] = []

/** One drive: the map and timeline with a shared cursor, its moments, and the summary beside them. */
export function DrivePage() {
  const id = useParams().id!
  const { units } = useViewer()
  const session = useResource(() => getSession(id), [id])
  const summary = useResource(() => getSummary(id).then(parseSummary), [id])
  const track = useResource(() => getTrack(id).then(parseTrack), [id])
  const [cursorS, setCursorS] = useState<number | null>(null)
  const [sharing, setSharing] = useState(false)
  // who can see it, refreshed in place after a share changes (a reload would close the dialog)
  const [sharedWith, setSharedWith] = useState<{ id: string; people: Person[] } | null>(null)
  const mapRef = useRef<HTMLDivElement>(null)

  const points = track.status === 'ready' ? track.data : NO_POINTS
  const sum = summary.status === 'ready' ? summary.data : null
  // stable between cursor moves, so the map keeps its markers instead of redrawing them
  const ms = useMemo(() => (sum ? momentsOf(sum) : NO_MOMENTS), [sum])
  const cursor = cursorS === null ? null : pointAt(points, cursorS)

  /** A moment picked from the list: put the cursor on it and bring the map into view to show where. */
  const showMoment = useCallback((s: number) => {
    setCursorS(s)
    const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    mapRef.current?.scrollIntoView({ block: 'nearest', behavior: still ? 'auto' : 'smooth' })
  }, [])

  const title = session.status === 'ready' ? driveTitle(session.data.started_at, id) : 'Drive'
  useEffect(() => {
    document.title = `${title} · CANStream`
  }, [title])

  const sharesChanged = useCallback(() => {
    getSession(id).then((x) => setSharedWith({ id, people: x.shared_with }), () => {
      // the dialog's own list shows the change; the header catches up on the next visit
    })
  }, [id])

  const reloadAll = () => {
    session.reload()
    summary.reload()
    track.reload()
  }

  if (session.status === 'loading') return <Loading what="the drive" />
  if (session.status === 'error') {
    return session.error.status === 404 ? (
      <Empty title="Drive not found">
        <div>It may have been deleted, or it isn't yours and isn't shared with you (any more).</div>
        <Link to="/">Go to your drives</Link>
      </Empty>
    ) : (
      <ErrorState title="Can't load this drive" message={session.error.message} onRetry={session.reload} />
    )
  }

  const s = session.data
  const pill = stateLabel(s.state, s.completeness_pct)
  const nothingArrived = s.state !== 'open' && s.completeness_pct !== null && s.completeness_pct <= 0
  const people = sharedWith?.id === id ? sharedWith.people : s.shared_with

  return (
    <>
      <div className="crumbs"><Link to="/">Drives</Link> ›</div>
      <div className="page-head">
        <div>
          <h1>{title}</h1>
          <div className="muted">
            {s.vehicle_name ?? 'No car'} · <span className={`pill ${pill.tone}`}>{pill.text}</span>
            {s.owner ? (
              <> · Shared by <strong className="who">{s.owner.name}</strong>: places they keep private are left out</>
            ) : people.length > 0 && (
              <> · Shared with <strong className="who" title={people.map((p) => p.name).join(', ')}>{audience(people)}</strong></>
            )}
          </div>
        </div>
        {!s.owner && <button className="btn" onClick={() => setSharing(true)}>Share</button>}
      </div>
      {sharing && (
        <ShareDialog target={{ kind: 'drive', sourceSession: s.source_session, startedAt: s.started_at, vehicleId: s.vehicle_id, vehicleName: s.vehicle_name }}
          onClose={() => setSharing(false)} onChanged={sharesChanged} />
      )}
      <StateBanner s={s} onRefresh={reloadAll} />
      <div className="drive-grid">
        <div className="stack">
          <div ref={mapRef}>
            <MapCard track={track} points={points} moments={ms} cursor={cursor} units={units} state={s.state}
              onPick={setCursorS} />
          </div>
          {points.length >= 2 && (
            <div className="card">
              <h2>Timeline</h2>
              <Timeline points={points} units={units} moments={ms} cursorS={cursor?.s ?? null}
                readout={readout(cursor, units)} onCursor={setCursorS} />
            </div>
          )}
          <MomentsCard summary={summary} moments={ms} cursorS={cursor?.s ?? null} units={units} onPick={showMoment} />
        </div>
        <div className="stack">
          <SummaryRail summary={summary} state={s.state} nothingArrived={nothingArrived} units={units} />
          <GForceCard points={points} cursor={cursor} sum={sum} />
          <DetailsCard s={s} sum={sum} units={units} />
        </div>
      </div>
    </>
  )
}

/** The cursor's second, as the app's tapped moment: what the car was doing, its g, the road. */
function readout(p: Point | null, u: U.Units): string {
  if (!p) return ''
  const gear = band('gear', p, u)
  return [
    `${U.duration(p.s)} into the drive`,
    p.kph === null ? null : U.speed(p.kph, u),
    p.rpm === null ? null : `${Math.trunc(p.rpm)} rpm`,
    p.throttlePct === null ? null : `throttle ${Math.trunc(p.throttlePct)}%`,
    gear && `gear ${gear.label}`,
    brakeText(p, u),
    gText(p),
    pointRoadText(p),
  ].filter(Boolean).join(' · ')
}

function StateBanner({ s, onRefresh }: { s: AppSession; onRefresh: () => void }) {
  if (s.state === 'open') {
    return (
      <div className="banner live" role="status">
        <p><strong>Still recording.</strong> This shows what has arrived so far; the summary comes once the drive ends.</p>
        <button className="btn small" onClick={onRefresh}>Refresh</button>
      </div>
    )
  }
  if (s.state === 'incomplete') {
    const pct = s.completeness_pct
    return (
      <div className="banner" role="status">
        <p>
          {pct !== null && pct <= 0
            ? "None of this drive's data has reached the server yet. The phone sends it when it can."
            : `${pct === null ? 'Some' : `${Math.round(100 - pct)}%`} of this drive's frames haven't reached the server.
              The phone sends the rest when it can; the numbers here cover what arrived.`}
        </p>
        <button className="btn small" onClick={onRefresh}>Refresh</button>
      </div>
    )
  }
  if (s.state === 'unterminated') {
    return (
      <div className="banner" role="status">
        <p>The phone never said this drive ended, so it may be missing its last part.</p>
      </div>
    )
  }
  return null
}

function MapCard(props: {
  track: Resource<Point[]>
  points: Point[]
  moments: Moment[]
  cursor: Point | null
  units: U.Units
  state: AppSession['state']
  onPick: (s: number) => void
}) {
  const { track, points, units } = props
  const available = useMemo(() => COLOR_BY.filter((c) => has(c.id, points)), [points])
  const [chosen, setChosen] = useState<ColorBy>('speed')
  const colorBy = available.some((c) => c.id === chosen) ? chosen : available[0]?.id ?? 'speed'

  if (track.status === 'loading') return <div className="card"><Loading what="the route" /></div>
  if (track.status === 'error') {
    return <div className="card"><ErrorState title="Can't load the route" message={track.error.message} onRetry={track.reload} /></div>
  }
  if (points.length < 2) {
    return (
      <div className="card">
        <Empty title="No route for this drive">
          {props.state === 'open' ? 'No GPS fix has arrived yet.' : 'No GPS fixes reached the server for this drive.'}
        </Empty>
      </div>
    )
  }
  return (
    <div className="card">
      <div className="map-head">
        <div role="group" aria-label="Colour the route by" className="chips">
          {available.map((c) => (
            <button key={c.id} className="chip" aria-pressed={c.id === colorBy} onClick={() => setChosen(c.id)}>{c.label}</button>
          ))}
        </div>
        <div className="legend" data-testid="legend">
          {legend(colorBy, units, points).map((b) => (
            <span key={b.label} style={{ '--c': b.color } as CSSProperties}>{b.label}</span>
          ))}
        </div>
      </div>
      <RouteMap points={points} colorBy={colorBy} units={units} moments={props.moments} cursor={props.cursor}
        onPick={props.onPick} />
      <div className="readout" aria-live="polite" data-testid="readout">
        {props.cursor ? readout(props.cursor, units) : <span className="muted">Click the route or the timeline to see a moment.</span>}
      </div>
    </div>
  )
}

const KINDS: { id: MomentKind | 'all'; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'hit', label: 'Road hits' },
  { id: 'corner', label: 'Corners' },
  { id: 'braking', label: 'Hard braking' },
]

function MomentsCard(props: {
  summary: Resource<DriveSummary>
  moments: Moment[]
  cursorS: number | null
  units: U.Units
  onPick: (s: number) => void
}) {
  const [kind, setKind] = useState<MomentKind | 'all'>('all')
  const shown = props.moments.filter((m) => kind === 'all' || m.kind === kind)
  return (
    <div className="card">
      <div className="map-head">
        <h2 style={{ margin: 0 }}>Moments</h2>
        {props.moments.length > 0 && (
          <div role="group" aria-label="Show" className="chips">
            {KINDS.map((k) => {
              const n = k.id === 'all' ? props.moments.length : props.moments.filter((m) => m.kind === k.id).length
              return <button key={k.id} className="chip" aria-pressed={kind === k.id} onClick={() => setKind(k.id)}>{k.label} {n}</button>
            })}
          </div>
        )}
      </div>
      {props.summary.status === 'loading' && <Loading what="moments" />}
      {props.summary.status === 'error' && (props.summary.error.status === 404
        ? <div className="muted">The drive's moments come with its summary.</div>
        : <ErrorState title="Can't load the moments" message={props.summary.error.message} onRetry={props.summary.reload} />)}
      {props.summary.status === 'ready' && props.moments.length === 0 && (
        <Empty title="Nothing stood out">No road hits, corners or hard stops on this drive.</Empty>
      )}
      {props.summary.status === 'ready' && props.moments.length > 0 && shown.length === 0 && (
        <Empty title="None of these on this drive" />
      )}
      {shown.length > 0 && (
        <table className="moments">
          <tbody>
            {shown.map((m, i) => (
              <tr key={i} aria-selected={m.s !== null && props.cursorS !== null && Math.abs(m.s - props.cursorS) < 1}
                onClick={() => m.s !== null && props.onPick(m.s)}>
                <td className="num muted" style={{ width: 70 }}>{m.s === null ? '–' : U.duration(m.s)}</td>
                <td><span className={`dot${m.kind === 'hit' ? ' hit' : ''}`} style={{ '--c': momentColor(m) } as CSSProperties} />
                  {momentTitle(m)}</td>
                <td className="num">{momentDetail(m, props.units)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  )
}

function SummaryMissing(props: { error: ApiError; state: AppSession['state']; nothingArrived: boolean; onRetry: () => void }) {
  if (props.error.status !== 404) {
    return <ErrorState title="Can't load the summary" message={props.error.message} onRetry={props.onRetry} />
  }
  // drive-summary works a drive out once it has ended (or gone quiet) and its last frame is a
  // couple of minutes old; a drive with no rows at all it never summarises
  const why = props.state === 'open' ? "It's worked out once the drive ends."
    : props.nothingArrived ? 'There is nothing to summarise until some of its data reaches the server.'
      : 'It usually follows a couple of minutes after the drive ends, once its frames have arrived.'
  return (
    <Empty title={props.nothingArrived ? 'No summary' : 'Summary not ready yet'}>
      <div>{why}</div>
      <button className="btn" onClick={props.onRetry}>Check again</button>
    </Empty>
  )
}

function SummaryRail(props: {
  summary: Resource<DriveSummary>
  state: AppSession['state']
  nothingArrived: boolean
  units: U.Units
}) {
  const { summary, units } = props
  if (summary.status === 'loading') return <div className="card"><Loading what="the summary" /></div>
  if (summary.status === 'error') {
    return (
      <div className="card">
        <SummaryMissing error={summary.error} state={props.state} nothingArrived={props.nothingArrived} onRetry={summary.reload} />
      </div>
    )
  }
  const d = summary.data
  const shares = d.road ? roadShares(d.road.kmByLevel, d.road.ratedKm) : []
  return (
    <>
      <div className="card" data-testid="summary-card">
        <h2>Summary</h2>
        <div className="tiles">
          {tiles(d, units).map((t) => (
            <div className="tile" key={t.label}><div className="v num">{t.value}</div><div className="l">{t.label}</div></div>
          ))}
        </div>
      </div>
      <div className="card" data-testid="road-card">
        <h2>Road</h2>
        {!d.road && <div className="muted">This drive's summary was made before road ratings.</div>}
        {d.road && (d.road.axis === null || d.road.ratedKm <= 0) && <div className="muted">{roadText(d.road, units)}</div>}
        {d.road && d.road.axis !== null && d.road.ratedKm > 0 && (
          <>
            <RoadBar kmByLevel={d.road.kmByLevel} ratedKm={d.road.ratedKm} big />
            <Lines numeric style={{ marginTop: 12 }} rows={ROAD_BANDS.map((b, i): Line => [
              b.label, <><span className="dot" style={{ '--c': b.color } as CSSProperties} />{b.label}</>, `${Math.round(shares[i])}%`,
            ])} />
            <p className="muted" style={{ fontSize: 13, marginBottom: 0 }}>
              Shares of the {U.distance(d.road.ratedKm, units)} driven at {U.speed(RATED_FROM_KPH, units)} or more ·{' '}
              {d.road.hits.length} {d.road.hits.length === 1 ? 'hit' : 'hits'}
              {d.road.scale !== 1 && <> · road scale ×{U.scaleText(d.road.scale)} for this car</>}
            </p>
          </>
        )}
      </div>
    </>
  )
}

/** A row of a label/value list: its key, label and value. */
type Line = [key: string, label: ReactNode, value: ReactNode]

function Lines({ rows, numeric = false, style }: { rows: Line[]; numeric?: boolean; style?: CSSProperties }) {
  return (
    <dl className="lines" style={style}>
      {rows.map(([key, label, value]) => (
        <Fragment key={key}><dt>{label}</dt><dd className={numeric ? 'num' : undefined}>{value}</dd></Fragment>
      ))}
    </dl>
  )
}

/** The g-g plot from the route's seconds (there before the summary is), with the summary's peaks. */
function GForceCard({ points, cursor, sum }: { points: Point[]; cursor: Point | null; sum: DriveSummary | null }) {
  const plotted = points.some((p) => p.latG !== null && p.lonG !== null)
  const peaks: [string, string][] = !sum ? [] : [
    sum.peakBrakingG === null ? null : ['Braking', U.g(sum.peakBrakingG)],
    sum.peakAccelerationG === null ? null : ['Accelerating', U.g(sum.peakAccelerationG)],
    ...(sum.peakRightG !== null && sum.peakLeftG !== null
      ? [['Cornering right', U.g(sum.peakRightG)], ['Cornering left', U.g(sum.peakLeftG)]]
      : [sum.peakLateralG === null ? null : ['Cornering', U.g(sum.peakLateralG)]]),
  ].filter((x): x is [string, string] => x !== null)
  if (!plotted && peaks.length === 0) return null
  return (
    <div className="card" data-testid="gforce-card">
      <h2>G-force</h2>
      {plotted ? <GgPlot points={points} cursor={cursor} /> : <div className="muted">No g readings to plot for this drive.</div>}
      {peaks.length > 0 && <Lines numeric style={{ marginTop: 8 }} rows={peaks.map(([k, v]): Line => [k, k, v])} />}
    </div>
  )
}

function DetailsCard({ s, sum, units }: { s: AppSession; sum: DriveSummary | null; units: U.Units }) {
  const navigate = useNavigate()
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const recording = s.state === 'open'
  const drive = driveOf(s.started_at, s.source_session)

  const remove = () => {
    setBusy(true)
    setError(null)
    deleteSession(s.source_session).then(
      () => navigate('/', { state: { toast: `Deleted the ${drive}` } }),
      (e: unknown) => {
        setBusy(false)
        if (e instanceof SignedOut) return
        const status = e instanceof ApiError ? e.status : 0
        setError(status === 409 ? "This drive is still recording. Delete it once it's ended."
          : status === 503 ? "The drive's data couldn't be deleted, so nothing was. Try again shortly."
            : status === 404 ? 'This drive is already gone.'
              : e instanceof ApiError ? e.message : String(e))
      },
    )
  }

  return (
    <div className="card" data-testid="details-card">
      <h2>Details</h2>
      <Lines rows={[
        ...(sum ? lines(sum, units) : []).map(([k, v]): Line => [k, k, v]),
        ['Mode', 'Mode', s.mode ?? '–'],
        ['Recording', 'Recording', <span className="num" style={{ wordBreak: 'break-all' }}>{s.source_session}</span>],
      ]} />
      {!s.owner && <div style={{ marginTop: 16 }}>
        <button className="btn danger" disabled={recording} onClick={() => setConfirming(true)}
          title={recording ? "A drive can't be deleted while it's recording" : undefined}>
          Delete drive
        </button>
        {recording && <div className="muted" style={{ fontSize: 13, marginTop: 6 }}>Can't delete while it's recording.</div>}
      </div>}
      {confirming && (
        <ConfirmDialog title="Delete this drive?" confirmLabel="Delete drive" busy={busy} error={error}
          onConfirm={remove} onCancel={() => { setConfirming(false); setError(null) }}>
          <p>The <strong>{drive}</strong>, its route, summary and snapshots will be deleted. This can't be undone.</p>
        </ConfirmDialog>
      )}
    </div>
  )
}
