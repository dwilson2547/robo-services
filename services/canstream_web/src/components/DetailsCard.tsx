import { useState } from 'react'
import { useNavigate } from 'react-router-dom'

import { ApiError, type AppSession, deleteSession } from '../api/client'
import { SignedOut } from '../auth/session'
import { driveOf } from '../lib/sharing'
import { type DriveSummary, lines } from '../lib/summary'
import type { Units } from '../lib/units'
import { ConfirmDialog } from './ConfirmDialog'
import { type Line, Lines } from './Lines'

/** The drive's particulars, and deleting it when it's yours and over. */
export function DetailsCard({ s, sum, units }: { s: AppSession; sum: DriveSummary | null; units: Units }) {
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
