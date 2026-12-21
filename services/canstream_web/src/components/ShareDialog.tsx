import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router-dom'

import {
  ApiError, type Person, type Share, createShares, findPeople, listZones, removeShare, updateShare,
} from '../api/client'
import { useResource } from '../api/useResource'
import { useShares } from '../api/useShares'
import { SignedOut } from '../auth/session'
import { type Ends, LIVE_HELP, audience, driveOf, endsAt, endsText } from '../lib/sharing'
import { ConfirmDialog } from './ConfirmDialog'
import { EndsPicker } from './EndsPicker'
import { ErrorState, Loading } from './States'
import { Toast } from './Toast'

export type ShareTarget =
  | { kind: 'drive'; sourceSession: string; startedAt: string | null; vehicleId: number | null; vehicleName: string | null }
  | { kind: 'car'; vehicleId: number; vehicleName: string }

/** How long to wait after the last key before searching for people. */
const SEARCH_DELAY_MS = 250

/**
 * Share a drive, or every drive of its car, with people who have signed in: pick them, choose
 * live view and when it ends, see who has access and remove them. `live`, for a drive being
 * recorded: live view is ticked from the start, and someone who has access without it can get it.
 * View only. `onChanged` runs after every share or removal, so the page behind can show who has access.
 */
export function ShareDialog({ target, live = false, onClose, onChanged }: {
  target: ShareTarget
  live?: boolean
  onClose: () => void
  onChanged: () => void
}) {
  const id = useId()
  const shares = useShares()
  const zones = useResource(listZones, [])
  const [what, setWhat] = useState<'drive' | 'car'>(target.kind)
  const [picks, setPicks] = useState<Person[]>([])
  const [includeLive, setIncludeLive] = useState(live)
  const [ends, setEnds] = useState<Ends>('never')
  const [day, setDay] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [fields, setFields] = useState<Record<string, string>>({})
  const [removing, setRemoving] = useState<Share | null>(null)
  const [toast, setToast] = useState<{ message: string; undo?: number[] } | null>(null)
  const carId = target.vehicleId
  const carName = target.kind === 'car' ? target.vehicleName : target.vehicleName ?? 'its car'

  const mine = shares.data?.by_me ?? null
  // who sees what the dialog shares now: its own shares, and for a drive, its car's shares too
  const access = useMemo(() => {
    if (!mine) return null
    const ofCar = mine.filter((s) => s.kind === 'car' && carId !== null && s.vehicle_id === carId)
    if (what === 'car') return { direct: ofCar, viaCar: [] }
    const ofDrive = mine.filter((s) => s.kind === 'drive' && target.kind === 'drive' && s.source_session === target.sourceSession)
    return { direct: ofDrive, viaCar: ofCar }
  }, [mine, what, carId, target])
  const hasAccess = useCallback((p: Person): string | null => {
    if (!access) return null
    const direct = access.direct.find((s) => s.active && s.grantee.id === p.id)
    if (direct) return live && !direct.include_live ? 'Has access without live view: turn it on below' : 'Already has access'
    // through the car but not live: this drive can still be shared with them live
    const viaCar = access.viaCar.find((s) => s.active && s.grantee.id === p.id)
    return viaCar && (viaCar.include_live || !live) ? `Sees every drive of ${carName}` : null
  }, [access, carName, live])

  const refreshShares = shares.refresh
  const changed = useCallback(() => {
    refreshShares()
    onChanged()
  }, [refreshShares, onChanged])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy && !removing) onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [busy, removing, onClose])

  const share = () => {
    const end = endsAt(ends, day, new Date())
    if ('error' in end) {
      setFields({ ends_at: end.error })
      return
    }
    if (picks.length === 0) {
      setFields({ grantee_ids: 'Add someone to share with' })
      return
    }
    setBusy(true)
    setError(null)
    setFields({})
    const on = target.kind === 'drive' && what === 'drive' ? { source_session: target.sourceSession } : { vehicle_id: carId! }
    createShares({ ...on, grantee_ids: picks.map((p) => p.id), include_live: includeLive, ends_at: end.value }).then(
      (made) => {
        setBusy(false)
        setPicks([])
        setToast({ message: `Shared with ${audience(made.map((s) => s.grantee))}`, undo: made.map((s) => s.id) })
        changed()
      },
      (e: unknown) => {
        setBusy(false)
        if (e instanceof SignedOut) return
        const err = e instanceof ApiError ? e : new ApiError(0, String(e))
        if (Object.keys(err.fields).length) setFields(err.fields)
        else setError(err.status === 404 ? `This ${what === 'car' ? 'car' : 'drive'} is gone, or isn't yours to share.` : err.message)
      },
    )
  }

  const turnOnLive = (s: Share) => {
    setBusy(true)
    setError(null)
    updateShare(s.id, { include_live: true, ends_at: s.ends_at }).then(
      () => {
        setBusy(false)
        setToast({ message: `${s.grantee.name} can watch live now` })
        changed()
      },
      (e: unknown) => {
        setBusy(false)
        if (e instanceof SignedOut) return
        if (e instanceof ApiError && e.status === 404) return changed()  // removed meanwhile: the list says so
        setError(`Couldn't turn on live view for ${s.grantee.name}: ${e instanceof ApiError ? e.message : String(e)}`)
      },
    )
  }

  const undo = useCallback((ids: number[]) => {
    Promise.all(ids.map((i) => removeShare(i).catch((e: unknown) => {
      if (!(e instanceof ApiError && e.status === 404)) throw e  // already removed: what Undo wanted
    }))).then(
      () => {
        setToast({ message: 'Undone: not shared' })
        changed()
      },
      (e: unknown) => {
        if (e instanceof SignedOut) return
        setToast({ message: `Couldn't undo: ${e instanceof ApiError ? e.message : String(e)}. Remove them below.` })
        changed()
      },
    )
  }, [changed])

  const zoneCount = zones.status === 'ready' ? zones.data.length : null
  const closeToast = useCallback(() => setToast(null), [])
  const toastAction = useMemo(() => {
    const ids = toast?.undo
    return ids ? { label: 'Undo', run: () => undo(ids) } : undefined
  }, [toast, undo])

  return (
    <div className="scrim" onMouseDown={(e) => e.target === e.currentTarget && !busy && !removing && onClose()}>
      <div className="dialog wide share-dialog" role="dialog" aria-modal="true" aria-labelledby={`${id}-title`}>
        <h2 id={`${id}-title`}>Share {target.kind === 'drive' ? `the ${driveOf(target.startedAt, target.sourceSession)}` : `every drive of ${target.vehicleName}`}</h2>

        {target.kind === 'drive' && target.vehicleId !== null && (
          <fieldset className="choice">
            <legend>What</legend>
            <label><input type="radio" name={`${id}-what`} checked={what === 'drive'} onChange={() => setWhat('drive')} /> This drive</label>
            <label>
              <input type="radio" name={`${id}-what`} checked={what === 'car'} onChange={() => setWhat('car')} />{' '}
              Every drive of {carName}, past and new
            </label>
          </fieldset>
        )}
        {target.kind === 'car' && <p className="muted">Its drives so far and every drive you record in it from now on.</p>}

        <PeoplePicker picks={picks} error={fields.grantee_ids} hasAccess={hasAccess}
          onAdd={(p) => { setPicks((ps) => [...ps, p]); setFields({}) }}
          onDrop={(p) => setPicks((ps) => ps.filter((x) => x.id !== p.id))} />

        <label className="check">
          <input type="checkbox" checked={includeLive} onChange={(e) => setIncludeLive(e.target.checked)} />
          Let them watch while you drive
          <span className="help">{LIVE_HELP}</span>
        </label>

        <EndsPicker value={ends} day={day} error={fields.ends_at}
          onChange={(value, on) => { setEnds(value); setDay(on); setFields({}) }} />

        {error && <div className="field-error" role="alert">{error}</div>}
        <div className="actions">
          <button className="btn" onClick={onClose} disabled={busy}>Close</button>
          <button className="btn primary" onClick={share} disabled={busy}>{busy ? 'Sharing…' : 'Share'}</button>
        </div>

        <section className="access" aria-label="Who has access">
          <h3>Who has access</h3>
          {!access && !shares.error && <Loading what="who has access" />}
          {shares.error && <ErrorState title="Can't load who has access" message={shares.error.message} onRetry={shares.reload} />}
          {shares.refreshError && <div className="field-error" role="alert">Couldn't refresh the list: {shares.refreshError}</div>}
          {access && (
            <ul className="people">
              <li><span><strong>You</strong></span><span className="muted">Owner</span></li>
              {access.direct.map((s) => (
                <SharedPerson key={s.id} share={s} onRemove={() => setRemoving(s)} busy={busy}
                  onLive={live && s.active && !s.include_live ? () => turnOnLive(s) : undefined} />
              ))}
              {access.viaCar.map((s) => (
                <li key={s.id}>
                  <span>
                    <strong>{s.grantee.name}</strong>
                    <span className="sub">Sees every drive of {carName}{live && !s.include_live && ' once it is over'}: change that from the car or Sharing</span>
                  </span>
                  <span className="muted">{s.active ? `Ends: ${endsText(s)}` : endsText(s)}</span>
                </li>
              ))}
            </ul>
          )}
        </section>

        <p className="privacy-note">
          {zoneCount === null ? 'Your privacy zones are hidden from everyone you share with.'
            : zoneCount === 0 ? 'You have no privacy zones: anyone you share with sees where your drives start and end.'
              : `Your ${zoneCount === 1 ? 'privacy zone is' : `${zoneCount} privacy zones are`} hidden from everyone you share with.`}{' '}
          <Link to="/sharing#zones" onClick={onClose}>Manage zones</Link>
        </p>
      </div>

      {removing && (
        <RemoveShare share={removing} onDone={() => { setRemoving(null); changed() }} onCancel={() => setRemoving(null)} />
      )}
      {toast && <Toast message={toast.message} onDone={closeToast} action={toastAction} />}
    </div>
  )
}

/** Someone who has access, on what terms, with Remove and, given `onLive`, live view to turn on: a row of a `people` list. */
export function SharedPerson({ share: s, onRemove, onLive, busy }: {
  share: Share
  onRemove: () => void
  onLive?: () => void
  busy?: boolean
}) {
  return (
    <li>
      <span><strong>{s.grantee.name}</strong>{s.grantee.email && <span className="sub">{s.grantee.email}</span>}</span>
      <span className="muted">
        {s.include_live && <span className="pill">Live</span>} {s.active ? `Ends: ${endsText(s)}` : endsText(s)}
      </span>
      {onLive && <button className="btn small" onClick={onLive} disabled={busy}>Turn on live view</button>}
      <button className="btn small danger" onClick={onRemove}>Remove</button>
    </li>
  )
}

/** Confirm, then remove one share: the person stops seeing it at once. */
export function RemoveShare({ share, onDone, onCancel }: { share: Share; onDone: () => void; onCancel: () => void }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const what = share.kind === 'car' ? `every drive of ${share.vehicle_name ?? 'the car'}` : 'this drive'
  const remove = () => {
    setBusy(true)
    setError(null)
    removeShare(share.id).then(onDone, (e: unknown) => {
      if (e instanceof ApiError && e.status === 404) return onDone()  // already removed
      setBusy(false)
      if (!(e instanceof SignedOut)) setError(e instanceof ApiError ? e.message : String(e))
    })
  }
  return (
    <ConfirmDialog title={`Stop sharing with ${share.grantee.name}?`} confirmLabel="Remove" busyLabel="Removing…"
      busy={busy} error={error} onConfirm={remove} onCancel={onCancel}>
      <p>{share.grantee.name} stops seeing {what} straight away.</p>
    </ConfirmDialog>
  )
}

/** Search people who have signed in (two letters or more) and add them; Enter adds the highlighted one. */
function PeoplePicker({ picks, error, hasAccess, onAdd, onDrop }: {
  picks: Person[]
  error?: string
  hasAccess: (p: Person) => string | null
  onAdd: (p: Person) => void
  onDrop: (p: Person) => void
}) {
  const id = useId()
  const [query, setQuery] = useState('')
  const [found, setFound] = useState<{ q: string; people: Person[] } | { q: string; error: string } | null>(null)
  const [active, setActive] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const q = query.trim()

  useEffect(() => {
    inputRef.current?.focus()
  }, [])

  useEffect(() => {
    if (q.length < 2) {
      setFound(null)
      return
    }
    let live = true
    const t = window.setTimeout(() => {
      findPeople(q).then(
        (people) => live && setFound({ q, people }),
        (e: unknown) => live && !(e instanceof SignedOut) && setFound({ q, error: e instanceof ApiError ? e.message : String(e) }),
      )
    }, SEARCH_DELAY_MS)
    return () => {
      live = false
      window.clearTimeout(t)
    }
  }, [q])

  const shown = found && 'people' in found ? found.people.filter((p) => !picks.some((x) => x.id === p.id)) : []
  const add = (p: Person) => {
    if (hasAccess(p)) return
    onAdd(p)
    setQuery('')
    setFound(null)
    setActive(0)
    inputRef.current?.focus()
  }
  const open = q.length >= 2

  return (
    <div className="field people-picker">
      <label htmlFor={`${id}-input`}>People</label>
      {picks.length > 0 && (
        <ul className="picked" aria-label="Sharing with">
          {picks.map((p) => (
            <li key={p.id}>
              {p.name}
              <button className="chip-x" aria-label={`Don't share with ${p.name}`} onClick={() => onDrop(p)}>×</button>
            </li>
          ))}
        </ul>
      )}
      <input id={`${id}-input`} ref={inputRef} role="combobox" aria-expanded={open} aria-controls={`${id}-list`}
        aria-autocomplete="list" aria-invalid={Boolean(error)} aria-describedby={error ? `${id}-error` : `${id}-help`}
        aria-activedescendant={open && shown[active] ? `${id}-opt-${active}` : undefined}
        autoComplete="off" placeholder="Name or email" value={query}
        onChange={(e) => { setQuery(e.target.value); setActive(0) }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') {
            e.preventDefault()
            setActive((a) => Math.min(shown.length - 1, a + 1))
          } else if (e.key === 'ArrowUp') {
            e.preventDefault()
            setActive((a) => Math.max(0, a - 1))
          } else if (e.key === 'Enter' && shown[active]) {
            e.preventDefault()
            add(shown[active])
          }
        }} />
      {error && <div className="field-error" id={`${id}-error`}>{error}</div>}
      {!error && <div className="help" id={`${id}-help`}>Only people who have signed in to CANStream once.</div>}
      {open && (
        <ul id={`${id}-list`} role="listbox" aria-label="People" className="found">
          {(!found || found.q !== q) && <li className="empty">Searching…</li>}
          {found?.q === q && 'error' in found && <li className="empty error">{found.error}</li>}
          {found?.q === q && 'people' in found && shown.length === 0 && (
            <li className="empty">
              No one called “{q}” has signed in to CANStream. Ask them to sign in once, then share again.
            </li>
          )}
          {found?.q === q && shown.map((p, i) => {
            const note = hasAccess(p)
            return (
              <li key={p.id} id={`${id}-opt-${i}`} role="option" aria-selected={i === active} aria-disabled={Boolean(note)}
                onMouseDown={(e) => { e.preventDefault(); add(p) }} onMouseEnter={() => setActive(i)}>
                <strong>{p.name}</strong>
                {p.email && <span className="sub">{p.email}</span>}
                {note && <span className="sub">{note}</span>}
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}
