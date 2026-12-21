import { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'

import { useViewer } from '../App'
import type { AppSession } from '../api/client'
import { useLive } from '../api/useLive'
import { useRecording } from '../api/useRecording'
import { DetailsCard } from '../components/DetailsCard'
import { ShareDrive, WhoSees } from '../components/DriveSharing'
import { LastMinutes } from '../components/LastMinutes'
import { GMeterCard, LinkCard, NowCard, RoadHereCard } from '../components/LiveCards'
import { RouteCard } from '../components/RouteCard'
import { Empty, Waiting } from '../components/States'
import { timeText } from '../lib/format'
import { FRESH_S, type Live, heading, route, routeKm } from '../lib/live'
import { liveName, names } from '../lib/sharing'
import type { Point } from '../lib/track'
import * as U from '../lib/units'

/** This long without a new second and the page says so: a healthy drive writes one a second. */
const QUIET_S = 20

/** The time, every second. */
function useNow(): number {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(t)
  }, [])
  return now
}

/** A drive being recorded, as it happens. `onOver` when it has ended: the page then turns into the drive's own. */
export function LiveDrive({ s, onOver, onChanged }: { s: AppSession; onOver: () => void; onChanged: () => void }) {
  const { units } = useViewer()
  const { status, live } = useLive(s.source_session, onOver)
  const now = useNow()
  const [follow, setFollow] = useState(true)
  const points = useMemo(() => route(live?.seconds ?? []), [live?.seconds])
  const km = useMemo(() => routeKm(points), [points])
  const name = liveName(s)

  const gone = status === 'gone'
  useEffect(() => {
    document.title = gone ? 'CANStream' : `Live: ${name} · CANStream`
  }, [gone, name])

  // nothing to watch here any more: the top bar's dot and the strip go with it
  const { refresh: lookAgain } = useRecording()
  useEffect(() => {
    if (gone) lookAgain()
  }, [gone, lookAgain])

  if (gone) {
    return (
      <Empty title={s.owner ? "This drive isn't shared with you any more" : 'This drive is gone'}>
        <div>{s.owner ? `${s.owner.name} may have stopped sharing it, or turned live view off.` : 'It has been deleted.'}</div>
        <Link to="/">Go to your drives</Link>
      </Empty>
    )
  }

  // the server's ages were right when its message came; they grow until the next
  const since = live ? Math.max(0, now - live.heardAt) / 1000 : 0
  const quietS = live && live.quietS !== null ? live.quietS + since : null
  const behindS = live && live.behindS !== null ? live.behindS + since : null
  const isQuiet = quietS !== null && quietS >= QUIET_S
  const watching = live?.watching ?? []
  // the newest second this viewer has isn't what the car does now
  const lastSeen = isQuiet || (live?.withheld ?? false)
  return (
    <>
      <div className="crumbs"><Link to="/">Drives</Link> › Live now</div>
      <div className="page-head">
        <div>
          <h1><span className="live-pill">Live</span> {name}, on the road now</h1>
          <div className="muted">
            {s.started_at && (
              <>Started {timeText(s.started_at)} · <span className="num">{U.duration(Math.max(0, now - Date.parse(s.started_at)) / 1000)}</span> so far</>
            )}
            {km > 0 && <> · <span className="num" data-testid="live-distance">{U.distance(km, units)}</span></>}
            {watching.length > 0 && (
              <> · <strong className="who">{names(watching)}</strong> {watching.length === 1 ? 'is' : 'are'} watching</>
            )}
            <WhoSees s={s} />
          </div>
        </div>
        <div className="head-buttons">
          <ShareDrive s={s} onChanged={onChanged} />
          <button className="btn toggle" aria-pressed={follow} onClick={() => setFollow((f) => !f)}>
            {follow ? 'Following the car' : 'Follow the car'}
          </button>
        </div>
      </div>
      {status === 'lost' && (
        <div className="banner" role="status">
          <p><strong>{live ? 'Connection lost, trying again.' : "Can't reach the live view, trying again."}</strong>{live && ' This is what had arrived by then.'}</p>
        </div>
      )}
      {status === 'live' && isQuiet && (
        <div className="banner" role="status">
          <p>
            <strong>No new data for {U.duration(quietS)}.</strong> The phone may be out of signal. It keeps recording, and the
            gap fills in when it reconnects.
          </p>
        </div>
      )}
      {!live && status === 'connecting' && <div className="card"><Waiting>Connecting to the drive…</Waiting></div>}
      {live && (
        <div className="drive-grid">
          <div className="stack">
            <LiveMap live={live} points={points} owner={s.owner?.name ?? null} units={units} follow={follow}
              onLetGo={() => setFollow(false)} quietS={quietS} isQuiet={isQuiet || status === 'lost'} />
            {live.seconds.length > 0 && <LastMinutes seconds={live.seconds} units={units} lastSeen={lastSeen} />}
          </div>
          <div className="stack">
            {live.seconds.length > 0 && (
              <div className={`stack${lastSeen ? ' last-seen' : ''}`}>
                {lastSeen && <div className="last-seen-note" role="status">As last seen, not as it is now</div>}
                <NowCard seconds={live.seconds} units={units} />
                <GMeterCard seconds={live.seconds} />
                <RoadHereCard seconds={live.seconds} hits={live.hits} units={units} />
              </div>
            )}
            <LinkCard seconds={live.seconds} quietS={quietS} behindS={behindS} isQuiet={isQuiet} />
            <DetailsCard s={s} sum={null} units={units} />
          </div>
        </div>
      )}
    </>
  )
}

function LiveMap({ live, points, owner, units, follow, onLetGo, quietS, isQuiet }: {
  live: Live
  points: Point[]
  /** whose drive it is when it isn't the viewer's */
  owner: string | null
  units: U.Units
  follow: boolean
  onLetGo: () => void
  quietS: number | null
  isQuiet: boolean
}) {
  // the same marks from one message to the next while the hits stay the same
  const moments = useMemo(() => live.hits.map((hit) => ({ kind: 'hit' as const, s: hit.s, lat: hit.lat, lon: hit.lon, hit })), [live.hits])
  const bearing = useMemo(() => heading(points), [points])
  const hidden = `The car is out of sight: it's somewhere ${owner ?? 'its owner'} keeps private, or has no GPS fix.`
  const last = points[points.length - 1]
  if (!last) {
    return (
      <div className="card">
        {live.withheld ? <Empty title="Nothing to show yet">{hidden}</Empty>
          : live.seconds.length === 0 ? <Empty title="Waiting for the first data">It's usually here a few seconds after the drive starts.</Empty>
            : <Empty title="No GPS fix yet">The map shows up with the first one.</Empty>}
      </div>
    )
  }
  const noFixS = live.seconds[live.seconds.length - 1].s - last.s
  return (
    <RouteCard points={points} units={units} moments={moments}
      car={{ at: live.withheld ? null : last, heading: bearing, follow, onLetGo }}>
      <div className="readout">
        {quietS !== null && (
          <span className={`updated num${isQuiet ? ' quiet' : ''}`}>Updated {U.duration(quietS)} ago</span>
        )}
        {live.withheld ? <span> · {hidden} The trail stops where it was last seen.</span>
          : noFixS > FRESH_S && <span> · No GPS fix right now: the car is where it last had one.</span>}
      </div>
    </RouteCard>
  )
}
