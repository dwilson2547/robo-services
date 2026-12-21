import { useEffect, useState } from 'react'

import { useViewer } from '../App'
import { ApiError, type AppDevice, listDevices, revokeUploadKey } from '../api/client'
import { useResource } from '../api/useResource'
import { SignedOut } from '../auth/session'
import { ConfirmDialog } from '../components/ConfirmDialog'
import { Empty, ErrorState, Loading } from '../components/States'
import { Toast } from '../components/Toast'
import { dateTimeText } from '../lib/format'

/** Units, your account, and the phones that upload for you. */
export function SettingsPage() {
  const { me, units, setUnits, signOut } = useViewer()
  const devices = useResource(listDevices, [])
  const [list, setList] = useState<AppDevice[] | null>(null)
  const [revoking, setRevoking] = useState<{ device: AppDevice; busy: boolean; error: string | null } | null>(null)
  const [toast, setToast] = useState<string | null>(null)

  useEffect(() => {
    document.title = 'Settings · CANStream'
  }, [])
  // the loaded list itself, not the resource (a new object every render, which would undo a revoke)
  const loaded = devices.status === 'ready' ? devices.data : null
  useEffect(() => {
    if (loaded) setList(loaded)
  }, [loaded])

  const revoke = () => {
    if (!revoking) return
    const { device } = revoking
    setRevoking({ ...revoking, busy: true, error: null })
    revokeUploadKey(device.device_id).then(
      () => {
        setList((l) => l && l.map((d) => (d.device_id === device.device_id ? { ...d, upload_key_at: null } : d)))
        setRevoking(null)
        setToast(`Revoked ${device.display_name}'s upload key`)
      },
      (e: unknown) => !(e instanceof SignedOut)
        && setRevoking((r) => r && { ...r, busy: false, error: e instanceof ApiError ? e.message : String(e) }),
    )
  }

  return (
    <>
      <div className="page-head"><h1>Settings</h1></div>
      <div className="stack settings">
        <section className="card" aria-labelledby="units-title">
          <h2 id="units-title">Units</h2>
          <div className="chips" role="group" aria-labelledby="units-title">
            <button className="chip" aria-pressed={units === 'imperial'} onClick={() => setUnits('imperial')}>Imperial (mi, mph, °F, psi)</button>
            <button className="chip" aria-pressed={units === 'metric'} onClick={() => setUnits('metric')}>Metric (km, km/h, °C, kPa)</button>
          </div>
          <p className="help">How this browser shows distances, speeds, temperatures and pressures. The app keeps its own setting.</p>
        </section>

        <section className="card" aria-labelledby="account-title">
          <h2 id="account-title">Account</h2>
          <dl className="lines">
            <dt>Name</dt><dd>{me.name || '—'}</dd>
            <dt>Email</dt><dd>{me.email || '—'}</dd>
          </dl>
          <p><button className="btn" onClick={() => void signOut()}>Sign out</button></p>
        </section>

        <section className="card" aria-labelledby="phones-title">
          <h2 id="phones-title">Phones</h2>
          <p className="help">
            The phones that have signed in to the app as you. Each registers an upload key so it can send drives without
            asking you to sign in again.
          </p>
          {devices.status === 'loading' && list === null && <Loading what="your phones" />}
          {devices.status === 'error' && list === null && (
            <ErrorState title="Couldn't load your phones" message={devices.error.message} onRetry={devices.reload} />
          )}
          {list !== null && list.length === 0 && (
            <Empty title="No phones yet">Sign in to the CANStream app on a phone and it shows here.</Empty>
          )}
          {list !== null && list.length > 0 && (
            <table className="drives devices">
              <thead><tr><th>Phone</th><th>Last seen</th><th>Upload key</th><th><span className="sr-only">Revoke</span></th></tr></thead>
              <tbody>
                {list.map((d) => (
                  <tr key={d.device_id}>
                    <td>{d.display_name}{d.display_name !== d.device_id && <div className="sub">{d.device_id}</div>}</td>
                    <td data-label="Last seen">{d.last_seen_at ? dateTimeText(d.last_seen_at) : 'Never'}</td>
                    <td data-label="Upload key">{d.upload_key_at ? `Since ${dateTimeText(d.upload_key_at)}` : <span className="muted">None</span>}</td>
                    <td className="right">
                      {d.upload_key_at && (
                        <button className="btn small danger" onClick={() => setRevoking({ device: d, busy: false, error: null })}>Revoke…</button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
      </div>

      {revoking && (
        <ConfirmDialog title={`Revoke ${revoking.device.display_name}'s upload key?`} confirmLabel="Revoke" busyLabel="Revoking…"
          busy={revoking.busy} error={revoking.error} onConfirm={revoke} onCancel={() => setRevoking(null)}>
          <p>
            The phone can't upload with that key any more. It goes on uploading through its own sign-in, and registers a new
            key the next time you sign out of the app and back in.
          </p>
        </ConfirmDialog>
      )}
      {toast && <Toast message={toast} onDone={() => setToast(null)} />}
    </>
  )
}
