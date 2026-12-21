import { useCallback, useEffect, useRef, useState } from 'react'
import { Link, useLocation } from 'react-router-dom'

import { useViewer } from '../App'
import {
  ApiError, type Share, type Zone, type ZoneIn, createZone, deleteZone, getTrack, listSessions, listZones,
  setShareHidden, updateShare, updateZone,
} from '../api/client'
import { useResource } from '../api/useResource'
import { useShares } from '../api/useShares'
import { SignedOut } from '../auth/session'
import { ConfirmDialog } from '../components/ConfirmDialog'
import { Field } from '../components/Field'
import { RemoveShare } from '../components/ShareDialog'
import { Empty, ErrorState, Loading } from '../components/States'
import { Toast } from '../components/Toast'
import { type LatLon, ZoneMap } from '../components/ZoneMap'
import { dateText } from '../lib/format'
import {
  ENDS_LABELS, type Ends, ZONE_MAX_M, ZONE_MIN_M, endsAt, endsText, shareWhat, todayInput, zoneSize,
} from '../lib/sharing'
import { parseTrack } from '../lib/track'
import type { Units } from '../lib/units'

/** What you share, what others share with you, and the places nobody you share with sees. */
export function SharingPage() {
  const { units } = useViewer()
  const { data, error, reload, refresh, refreshError } = useShares()
  const [toast, setToast] = useState<string | null>(null)
  const closeToast = useCallback(() => setToast(null), [])

  useEffect(() => {
    document.title = 'Sharing · CANStream'
  }, [])

  return (
    <>
      <div className="page-head"><h1>Sharing</h1></div>
      {refreshError && <div className="field-error" role="alert">Couldn't refresh the lists: {refreshError}</div>}
      <div className="stack sharing">
        <section className="card" aria-labelledby="by-me">
          <h2 id="by-me">Shared by you</h2>
          {!data && !error && <Loading what="what you share" />}
          {error && <ErrorState title="Can't load what you share" message={error.message} onRetry={reload} />}
          {data && <SharedByMe shares={data.by_me} onChanged={refresh} onToast={setToast} />}
        </section>
        <section className="card" aria-labelledby="with-me">
          <h2 id="with-me">Shared with you</h2>
          {!data && !error && <Loading what="what's shared with you" />}
          {error && <ErrorState title="Can't load what's shared with you" message={error.message} onRetry={reload} />}
          {data && <SharedWithMe shares={data.with_me} onChanged={refresh} onToast={setToast} />}
        </section>
        <Zones units={units} onToast={setToast} />
      </div>
      {toast && <Toast message={toast} onDone={closeToast} />}
    </>
  )
}

function SharedByMe({ shares, onChanged, onToast }: { shares: Share[]; onChanged: () => void; onToast: (t: string) => void }) {
  const [changing, setChanging] = useState<Share | null>(null)
  const [removing, setRemoving] = useState<Share | null>(null)
  if (shares.length === 0) {
    return (
      <Empty title="You haven't shared anything">
        <div>Open a drive or a car and press Share.</div>
        <Link to="/?whose=mine">Go to your drives</Link>
      </Empty>
    )
  }
  return (
    <>
      <table className="drives shares">
        <thead>
          <tr><th>What</th><th>With</th><th>Live view</th><th>Ends</th><th><span className="sr-only">Actions</span></th></tr>
        </thead>
        <tbody>
          {shares.map((s) => (
            <tr key={s.id} className={s.active ? '' : 'ended'}>
              <td>
                <Link to={s.kind === 'drive' ? `/drives/${encodeURIComponent(s.source_session ?? '')}` : `/cars/${s.vehicle_id}`}>
                  {shareWhat(s)}
                </Link>
              </td>
              <td data-label="With">{s.grantee.name}{s.grantee.email && <span className="sub">{s.grantee.email}</span>}</td>
              <td data-label="Live view">{s.include_live ? 'Yes' : 'No'}</td>
              <td data-label="Ends">{endsText(s)}</td>
              <td className="right nowrap">
                <button className="btn small" onClick={() => setChanging(s)}>Change</button>{' '}
                <button className="btn small danger" onClick={() => setRemoving(s)}>Remove</button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {changing && (
        <ChangeShare share={changing} onCancel={() => setChanging(null)}
          onDone={() => {
            setChanging(null)
            onToast(`Changed what ${changing.grantee.name} gets`)
            onChanged()
          }} />
      )}
      {removing && (
        <RemoveShare share={removing} onCancel={() => setRemoving(null)}
          onDone={() => {
            setRemoving(null)
            onToast(`Stopped sharing with ${removing.grantee.name}`)
            onChanged()
          }} />
      )}
    </>
  )
}

type ChangeEnds = Ends | 'keep'

/** A share's live view and end. A new end brings an ended share back. */
function ChangeShare({ share, onDone, onCancel }: { share: Share; onDone: () => void; onCancel: () => void }) {
  const keep = share.active && share.ends_at !== null
  const [live, setLive] = useState(share.include_live)
  const [ends, setEnds] = useState<ChangeEnds>(keep ? 'keep' : share.ends_at === null ? 'never' : '7d')
  const [day, setDay] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [endsError, setEndsError] = useState<string | null>(null)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && !busy && onCancel()
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [busy, onCancel])

  const save = () => {
    const end = ends === 'keep' ? { value: share.ends_at } : endsAt(ends, day, new Date())
    if ('error' in end) return setEndsError(end.error)
    setBusy(true)
    setError(null)
    setEndsError(null)
    updateShare(share.id, { include_live: live, ends_at: end.value }).then(onDone, (e: unknown) => {
      setBusy(false)
      if (e instanceof SignedOut) return
      const err = e instanceof ApiError ? e : new ApiError(0, String(e))
      if (err.fields.ends_at) setEndsError(err.fields.ends_at)
      else setError(err.status === 404 ? 'This share was removed meanwhile.' : err.message)
    })
  }

  return (
    <div className="scrim" onMouseDown={(e) => e.target === e.currentTarget && !busy && onCancel()}>
      <div className="dialog" role="dialog" aria-modal="true" aria-labelledby="change-title">
        <h2 id="change-title">Change sharing with {share.grantee.name}</h2>
        <p className="muted">{shareWhat(share)}</p>
        <label className="check">
          <input type="checkbox" checked={live} onChange={(e) => setLive(e.target.checked)} />
          Let them watch while you drive
        </label>
        <div className="ends-row">
          <Field label="Ends" error={endsError}>
            {(input) => (
              <select {...input} value={ends} onChange={(e) => { setEnds(e.target.value as ChangeEnds); setEndsError(null) }}>
                {keep && <option value="keep">As it is: {endsText(share)}</option>}
                {(Object.keys(ENDS_LABELS) as Ends[]).map((k) => <option key={k} value={k}>{ENDS_LABELS[k]}</option>)}
              </select>
            )}
          </Field>
          {ends === 'date' && (
            <Field label="Day">
              {(input) => <input {...input} type="date" min={todayInput(new Date())} value={day}
                onChange={(e) => { setDay(e.target.value); setEndsError(null) }} />}
            </Field>
          )}
        </div>
        {!share.active && <p className="help">It ended {share.ends_at ? dateText(share.ends_at) : ''}: a new end shares it again.</p>}
        {error && <div className="field-error" role="alert">{error}</div>}
        <div className="actions">
          <button className="btn" onClick={onCancel} disabled={busy}>Cancel</button>
          <button className="btn primary" onClick={save} disabled={busy}>{busy ? 'Saving…' : 'Save'}</button>
        </div>
      </div>
    </div>
  )
}

function SharedWithMe({ shares, onChanged, onToast }: { shares: Share[]; onChanged: () => void; onToast: (t: string) => void }) {
  const [showHidden, setShowHidden] = useState(false)
  const [busy, setBusy] = useState<number | null>(null)
  const hidden = shares.filter((s) => s.hidden).length
  const shown = showHidden ? shares : shares.filter((s) => !s.hidden)

  const hide = (s: Share, hide: boolean) => {
    setBusy(s.id)
    setShareHidden(s.id, hide).then(
      () => {
        setBusy(null)
        onToast(!hide ? 'Back in your lists'
          : s.kind === 'drive' ? 'Hidden from your drives. It still opens from here.' : 'Hidden from your drives. Show it again here to see them.')
        onChanged()
      },
      (e: unknown) => {
        setBusy(null)
        if (e instanceof SignedOut) return
        onToast(e instanceof ApiError && e.status === 404 ? 'That share has ended or was removed.' : `Couldn't change it: ${e instanceof ApiError ? e.message : String(e)}`)
        onChanged()
      },
    )
  }

  if (shares.length === 0) {
    return <Empty title="Nobody has shared a drive with you yet">When someone shares a drive or a car with you, it shows up here and in your drives.</Empty>
  }
  return (
    <>
      {hidden > 0 && (
        <label className="check inline">
          <input type="checkbox" checked={showHidden} onChange={(e) => setShowHidden(e.target.checked)} />
          Show {hidden} hidden
        </label>
      )}
      {shown.length === 0 ? (
        <Empty title="Everything shared with you is hidden">Tick "Show {hidden} hidden" to see it.</Empty>
      ) : (
        <table className="drives shares">
          <thead>
            <tr><th>From</th><th>What</th><th>Live view</th><th>Since</th><th>Ends</th><th><span className="sr-only">Actions</span></th></tr>
          </thead>
          <tbody>
            {shown.map((s) => (
              <tr key={s.id} className={s.hidden ? 'ended' : ''}>
                <td data-label="From">{s.owner.name}{s.owner.email && <span className="sub">{s.owner.email}</span>}</td>
                <td data-label="What">
                  {/* a hidden car's drives are in no list, so there is nothing to link to until it's shown again */}
                  {s.kind === 'car' && s.hidden ? shareWhat(s) : (
                    <Link to={s.kind === 'drive' ? `/drives/${encodeURIComponent(s.source_session ?? '')}` : `/?whose=shared&car=${s.vehicle_id}`}>
                      {shareWhat(s)}
                    </Link>
                  )}
                </td>
                <td data-label="Live view">{s.include_live ? 'Allowed' : 'No'}</td>
                <td data-label="Since">{dateText(s.created_at)}</td>
                <td data-label="Ends">{endsText(s)}</td>
                <td className="right nowrap">
                  <button className="btn small" disabled={busy === s.id} onClick={() => hide(s, !s.hidden)}>
                    {s.hidden ? 'Show again' : 'Hide from my list'}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  )
}

type Draft = ZoneIn & { id: number | null }

const DEFAULT_RADIUS_M = 300

/** Where the user's latest drive began, to start the zone map there: often home. */
async function latestStart(): Promise<LatLon | null> {
  const [latest] = await listSessions({ limit: 1, offset: 0, whose: 'mine' })
  if (!latest) return null
  const first = parseTrack(await getTrack(latest.source_session))[0]
  return first ? [first.lat, first.lon] : null
}

function Zones({ units, onToast }: { units: Units; onToast: (t: string) => void }) {
  const location = useLocation()
  const zones = useResource(listZones, [])
  const [list, setList] = useState<Zone[] | null>(null)
  const [start, setStart] = useState<LatLon | null>(null)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [fields, setFields] = useState<Record<string, string>>({})
  const [deleting, setDeleting] = useState<Zone | null>(null)
  const [deleteBusy, setDeleteBusy] = useState(false)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const view = useRef<LatLon | null>(null)
  const section = useRef<HTMLElement>(null)
  const saved = list ?? (zones.status === 'ready' ? zones.data : null)

  useEffect(() => {
    if (location.hash === '#zones') section.current?.scrollIntoView()
  }, [location.hash])

  // no zones yet: look where the latest drive began. Only a starting view, so a failure just leaves the world map.
  const none = saved?.length === 0
  useEffect(() => {
    if (!none) return
    let live = true
    latestStart().then((at) => live && setStart(at), () => {})
    return () => {
      live = false
    }
  }, [none])

  const reload = () => listZones().then(setList, () => {
    setList(null)
    zones.reload()
  })

  const add = () => {
    const at = view.current ?? start
    setDraft({ id: null, name: saved?.length ? '' : 'Home', lat: at?.[0] ?? 0, lon: at?.[1] ?? 0, radius_m: DEFAULT_RADIUS_M })
    setFields({})
    setError(null)
  }
  const edit = (z: Zone) => {
    setDraft({ id: z.id, name: z.name, lat: z.lat, lon: z.lon, radius_m: z.radius_m })
    setFields({})
    setError(null)
  }

  const save = () => {
    if (!draft) return
    const name = draft.name.trim()
    if (!name) return setFields({ name: 'Give the zone a name' })
    setBusy(true)
    setError(null)
    setFields({})
    const body: ZoneIn = { name, lat: draft.lat, lon: draft.lon, radius_m: draft.radius_m }
    ;(draft.id === null ? createZone(body) : updateZone(draft.id, body)).then(
      () => {
        setBusy(false)
        setDraft(null)
        onToast('Zone saved: applied to every shared drive straight away, past ones included')
        void reload()
      },
      (e: unknown) => {
        setBusy(false)
        if (e instanceof SignedOut) return
        const err = e instanceof ApiError ? e : new ApiError(0, String(e))
        const { lat, lon, ...rest } = err.fields
        if (lat || lon) rest.place = 'Put the pin on the map'
        if (Object.keys(rest).length) setFields(rest)
        else setError(err.status === 404 ? 'This zone was deleted meanwhile.' : err.message)
      },
    )
  }

  const remove = () => {
    if (!deleting) return
    setDeleteBusy(true)
    setDeleteError(null)
    const gone = () => {
      setDeleteBusy(false)
      setDeleting(null)
      if (draft?.id === deleting.id) setDraft(null)
      onToast(`Deleted the zone ${deleting.name}`)
      void reload()
    }
    deleteZone(deleting.id).then(gone, (e: unknown) => {
      if (e instanceof ApiError && e.status === 404) return gone()
      setDeleteBusy(false)
      if (!(e instanceof SignedOut)) setDeleteError(e instanceof ApiError ? e.message : String(e))
    })
  }

  return (
    <section className="card" id="zones" ref={section} aria-labelledby="zones-title">
      <div className="map-head">
        <h2 id="zones-title" style={{ margin: 0 }}>Privacy zones</h2>
        {saved && !draft && <button className="btn" onClick={add}>Add a zone</button>}
      </div>
      <p className="help">
        Nobody you share with sees your route inside a zone, or the moments and road there: on every shared drive, past ones too.
        You always see your own drives whole.
      </p>
      {zones.status === 'loading' && !list && <Loading what="your privacy zones" />}
      {zones.status === 'error' && !list && <ErrorState title="Can't load your privacy zones" message={zones.error.message} onRetry={zones.reload} />}
      {saved && (
        <div className="zones-grid">
          <ZoneMap zones={saved.filter((z) => z.id !== draft?.id)} editing={draft} start={start}
            onMove={([lat, lon]) => setDraft((d) => d && { ...d, lat, lon })}
            onPick={(z) => !busy && edit(z)}
            onView={(c) => { view.current = c }} />
          <div>
            {draft ? (
              <div className="zone-editor">
                <h3>{draft.id === null ? 'New zone' : 'Edit zone'}</h3>
                <Field label="Name" error={fields.name}>
                  {(input) => <input {...input} value={draft.name} maxLength={100} autoFocus
                    onChange={(e) => { setDraft({ ...draft, name: e.target.value }); setFields({}) }} />}
                </Field>
                <Field label={`Reach: ${zoneSize(draft.radius_m, units)} from the pin`} error={fields.radius_m}>
                  {(input) => <input {...input} type="range" min={ZONE_MIN_M} max={ZONE_MAX_M} step={50} value={draft.radius_m}
                    aria-valuetext={zoneSize(draft.radius_m, units)}
                    onChange={(e) => setDraft({ ...draft, radius_m: Number(e.target.value) })} />}
                </Field>
                <p className={fields.place ? 'field-error' : 'help'}>{fields.place ?? 'Drag the pin, or click the map, to move the zone.'}</p>
                {error && <div className="field-error" role="alert">{error}</div>}
                <div className="actions">
                  <button className="btn" onClick={() => setDraft(null)} disabled={busy}>Cancel</button>
                  <button className="btn primary" onClick={save} disabled={busy}>{busy ? 'Saving…' : 'Save zone'}</button>
                </div>
              </div>
            ) : saved.length === 0 ? (
              <Empty title="No privacy zones">
                <div>Add a zone around home before sharing: drives often start and end there.</div>
              </Empty>
            ) : (
              <ul className="zone-list">
                {saved.map((z) => (
                  <li key={z.id}>
                    <span><strong>{z.name}</strong><span className="sub">{zoneSize(z.radius_m, units)} around the pin</span></span>
                    <button className="btn small" onClick={() => edit(z)}>Edit</button>
                    <button className="btn small danger" onClick={() => { setDeleting(z); setDeleteError(null) }}>Delete</button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}
      {deleting && (
        <ConfirmDialog title={`Delete the zone ${deleting.name}?`} confirmLabel="Delete zone" busy={deleteBusy} error={deleteError}
          onConfirm={remove} onCancel={() => setDeleting(null)}>
          <p>Everyone you share with sees your route there again, on past drives too.</p>
        </ConfirmDialog>
      )}
    </section>
  )
}
