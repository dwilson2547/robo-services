import { Link } from 'react-router-dom'

import type { AppSession } from '../api/client'
import { useRecording } from '../api/useRecording'
import { timeText } from '../lib/format'
import { liveName } from '../lib/sharing'
import * as U from '../lib/units'

/** This long without a word from the phone and the card says so. */
const QUIET_S = 60

/** The drives being recorded right now, above the list; nothing when there are none. */
export function LiveNow() {
  const { drives } = useRecording()
  if (drives.length === 0) return null
  return (
    <section className="live-now" aria-label="Live now">
      <h2>Live now</h2>
      <ul>
        {drives.map((d) => (
          <li key={`${d.device_id}/${d.source_session}`}>
            <Link to={`/drives/${encodeURIComponent(d.source_session)}`} className="card">
              <span className="live-dot" aria-hidden="true" />
              <span>
                <strong>{liveName(d)}</strong>
                <span className="sub">{about(d)}</span>
              </span>
              <span className="watch">Watch</span>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  )
}

/** "since 6:12 PM · no data for 3m10s · 1 watching". */
function about(d: AppSession): string {
  const quietS = d.last_heard_at === null ? null : (Date.now() - Date.parse(d.last_heard_at)) / 1000
  return [
    d.started_at ? `since ${timeText(d.started_at)}` : 'recording',
    quietS === null ? 'no data yet' : quietS >= QUIET_S && `no data for ${U.duration(quietS)}`,
    d.watching.length > 0 && `${d.watching.length} watching`,
  ].filter(Boolean).join(' · ')
}
