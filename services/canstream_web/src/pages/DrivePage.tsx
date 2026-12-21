import { type CSSProperties, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useParams } from 'react-router-dom'

import { useViewer } from '../App'
import { ApiError, type AppSession, getSession, getSummary, getTrack } from '../api/client'
import { useRecording } from '../api/useRecording'
import { type Resource, useResource } from '../api/useResource'
import { DetailsCard } from '../components/DetailsCard'
import { ShareDrive, WhoSees } from '../components/DriveSharing'
import { GgPlot } from '../components/GgPlot'
import { type Line, Lines } from '../components/Lines'
import { RoadBar } from '../components/RoadBar'
import { RouteCard } from '../components/RouteCard'
import { Empty, ErrorState, Loading } from '../components/States'
import { Timeline } from '../components/Timeline'
import { driveTitle, stateLabel, timeText } from '../lib/format'
import { type Moment, type MomentKind, momentColor, momentDetail, momentTitle, moments as momentsOf } from '../lib/moments'
import { type DriveSummary, RATED_FROM_KPH, parseSummary, roadShares, roadText, tiles } from '../lib/summary'
import { type Point, ROAD_BANDS, band, brakeText, gText, parseTrack, pointAt, roadText as pointRoadText } from '../lib/track'
import * as U from '../lib/units'
import { LiveDrive } from './LiveDrive'

const NO_POINTS: Point[] = []
const NO_MOMENTS: Moment[] = []

/** One drive: live while it is being recorded, then its map, timeline, moments and summary. */
export function DrivePage() {
  const id = useParams().id!
  const session = useResource(() => getSession(id), [id])
  const recording = useRecording()
  // the drive whose end was seen here, live
  const [sawEndOf, setSawEndOf] = useState<string | null>(null)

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
  if (s.state === 'open') {
    const over = () => {
      setSawEndOf(id)
      session.refresh()
      recording.refresh()
    }
    return <LiveDrive key={id} s={s} onOver={over} onChanged={session.refresh} />
  }
  return <DriveView key={id} s={s} sawEnd={sawEndOf === id} onChanged={session.refresh} />
}

/** How often to ask for the summary of a drive that is just over, and for how long: drive-summary
 *  works it out once the drive's last frame came a couple of minutes ago. */
const SUMMARY_EVERY_MS = 10_000
const SUMMARY_WITHIN_MS = 15 * 60_000

/** A drive that is over: the map and timeline with a shared cursor, its moments, and the summary beside them. */
function DriveView({ s, sawEnd, onChanged }: { s: AppSession; sawEnd: boolean; onChanged: () => void }) {
  const id = s.source_session
  const { units } = useViewer()
  const summary = useResource(() => getSummary(id).then(parseSummary), [id])
  const track = useResource(() => getTrack(id).then(parseTrack), [id])
  const [cursorS, setCursorS] = useState<number | null>(null)
  const mapRef = useRef<HTMLDivElement>(null)

  const points = track.status === 'ready' ? track.data : NO_POINTS
  const sum = summary.status === 'ready' ? summary.data : null
  // stable between cursor moves, so the map keeps its markers instead of redrawing them
  const ms = useMemo(() => (sum ? momentsOf(sum) : NO_MOMENTS), [sum])
  const cursor = cursorS === null ? null : pointAt(points, cursorS)

  /** A moment picked from the list: put the cursor on it and bring the map into view to show where. */
  const showMoment = useCallback((at: number) => {
    setCursorS(at)
    const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    mapRef.current?.scrollIntoView({ block: 'nearest', behavior: still ? 'auto' : 'smooth' })
  }, [])

  const title = driveTitle(s.started_at, id)
  useEffect(() => {
    document.title = `${title} · CANStream`
  }, [title])

  // just over: the summary turns up by itself, and with it the last of the route and its state. A
  // phone that had no signal sends the end, and the rest of the drive, long after it happened
  const [openedAt] = useState(Date.now)
  const over = s.ended_at !== null
  const news = Math.max(...[s.ended_at, s.last_heard_at].map((t) => (t === null ? 0 : Date.parse(t))), sawEnd ? openedAt : 0)
  const missing = summary.status === 'error' && summary.error.status === 404
  const { refresh: refreshSummary } = summary
  const { refresh: refreshTrack } = track
  useEffect(() => {
    if (!missing || !over) return
    const t = window.setInterval(() => {
      if (Date.now() - news > SUMMARY_WITHIN_MS || document.visibilityState !== 'visible') return
      refreshSummary()
      refreshTrack()
      onChanged()
    }, SUMMARY_EVERY_MS)
    return () => window.clearInterval(t)
  }, [missing, over, news, refreshSummary, refreshTrack, onChanged])
  const reloadAll = () => {
    summary.reload()
    track.reload()
    onChanged()
  }

  const pill = stateLabel(s.state, s.completeness_pct)
  const nothingArrived = s.completeness_pct !== null && s.completeness_pct <= 0
  return (
    <>
      <div className="crumbs"><Link to="/">Drives</Link> ›</div>
      <div className="page-head">
        <div>
          <h1>{title}</h1>
          <div className="muted">
            {s.vehicle_name ?? 'No car'} · <span className={`pill ${pill.tone}`}>{pill.text}</span>
            <WhoSees s={s} />
          </div>
        </div>
        <ShareDrive s={s} onChanged={onChanged} />
      </div>
      {sawEnd && s.ended_at && missing && (
        <div className="banner live" role="status">
          <p>
            <strong>The drive ended at {timeText(s.ended_at)}.</strong> Its summary shows up here by itself, usually in a
            couple of minutes.
          </p>
        </div>
      )}
      <StateBanner s={s} onRefresh={reloadAll} />
      <div className="drive-grid">
        <div className="stack">
          <div ref={mapRef}>
            <MapCard track={track} points={points} moments={ms} cursor={cursor} units={units} onPick={setCursorS} />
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
          <SummaryRail summary={summary} nothingArrived={nothingArrived} units={units} />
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
  onPick: (s: number) => void
}) {
  const { track, points, moments, cursor, units, onPick } = props
  if (track.status === 'loading') return <div className="card"><Loading what="the route" /></div>
  if (track.status === 'error') {
    return <div className="card"><ErrorState title="Can't load the route" message={track.error.message} onRetry={track.reload} /></div>
  }
  if (points.length < 2) {
    return (
      <div className="card">
        <Empty title="No route for this drive">No GPS fixes reached the server for this drive.</Empty>
      </div>
    )
  }
  return (
    <RouteCard points={points} units={units} moments={moments} cursor={cursor} onPick={onPick}>
      <div className="readout" aria-live="polite" data-testid="readout">
        {cursor ? readout(cursor, units) : <span className="muted">Click the route or the timeline to see a moment.</span>}
      </div>
    </RouteCard>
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

function SummaryMissing(props: { error: ApiError; nothingArrived: boolean; onRetry: () => void }) {
  if (props.error.status !== 404) {
    return <ErrorState title="Can't load the summary" message={props.error.message} onRetry={props.onRetry} />
  }
  // drive-summary works a drive out once it has ended (or gone quiet) and its last frame is a
  // couple of minutes old; a drive with no rows at all it never summarises
  const why = props.nothingArrived ? 'There is nothing to summarise until some of its data reaches the server.'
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
  nothingArrived: boolean
  units: U.Units
}) {
  const { summary, units } = props
  if (summary.status === 'loading') return <div className="card"><Loading what="the summary" /></div>
  if (summary.status === 'error') {
    return (
      <div className="card">
        <SummaryMissing error={summary.error} nothingArrived={props.nothingArrived} onRetry={summary.reload} />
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
