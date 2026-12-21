import { useState } from 'react'

import type { AppSession } from '../api/client'
import { audience } from '../lib/sharing'
import { ShareDialog } from './ShareDialog'

/** Whose drive it is, or who can see yours, as the end of the line under a drive's title. */
export function WhoSees({ s }: { s: AppSession }) {
  if (s.owner) return <> · Shared by <strong className="who">{s.owner.name}</strong>: places they keep private are left out</>
  if (s.shared_with.length === 0) return null
  return <> · Shared with <strong className="who" title={s.shared_with.map((p) => p.name).join(', ')}>{audience(s.shared_with)}</strong></>
}

/** Share one of your drives; `onChanged` after every share made or removed. */
export function ShareDrive({ s, onChanged }: { s: AppSession; onChanged: () => void }) {
  const [open, setOpen] = useState(false)
  if (s.owner) return null
  const recording = s.state === 'open'
  return (
    <>
      <button className="btn" onClick={() => setOpen(true)}>{recording ? 'Share live view' : 'Share'}</button>
      {open && (
        <ShareDialog target={{ kind: 'drive', sourceSession: s.source_session, startedAt: s.started_at, vehicleId: s.vehicle_id, vehicleName: s.vehicle_name }}
          live={recording} onClose={() => setOpen(false)} onChanged={onChanged} />
      )}
    </>
  )
}
