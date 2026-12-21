import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, NavLink, useBlocker, useNavigate, useParams } from 'react-router-dom'

import {
  ApiError, type DbcChoice, type Share, type Vehicle, type VehicleIn, createVehicle, deleteRoadScale, deleteVehicle,
  listDbcs, listRoadScales, listSessions, listShares, listVehicles, setRoadScale, updateVehicle,
} from '../api/client'
import { type Resource, useResource } from '../api/useResource'
import { SignedOut } from '../auth/session'
import { Combobox, type Option } from '../components/Combobox'
import { ConfirmDialog } from '../components/ConfirmDialog'
import { Field } from '../components/Field'
import { RemoveShare, ShareDialog } from '../components/ShareDialog'
import { Empty, ErrorState, Loading } from '../components/States'
import { Toast } from '../components/Toast'
import { formatFilter, parseFilter } from '../lib/canFilter'
import { dateText } from '../lib/format'
import { endsText } from '../lib/sharing'
import * as RS from '../lib/roadScale'
import { scaleText } from '../lib/units'

/** A value the car list loads per car, after the list: undefined while it loads. */
type Loaded<T> = T | 'error' | undefined

type Cars = { status: 'loading' } | { status: 'error'; error: ApiError } | { status: 'ready'; cars: Vehicle[] }

const byName = (a: Vehicle, b: Vehicle) => a.name.localeCompare(b.name)
const describe = (e: unknown) => (e instanceof ApiError ? e.message : String(e))

/** Your cars on the left, the one picked (or a new one) in the editor on the right. */
export function CarsPage({ isNew = false }: { isNew?: boolean }) {
  const { id } = useParams()
  const carId = isNew || id === undefined ? null : Number(id)
  const [cars, setCars] = useState<Cars>({ status: 'loading' })
  const [attempt, setAttempt] = useState(0)
  // under each name: its last drive and current road scale, each loaded on its own so one failing
  // doesn't hide the other
  const [lastDrive, setLastDrive] = useState<Record<number, Loaded<string | null>>>({})
  const [listedScale, setListedScale] = useState<Record<number, Loaded<number>>>({})
  // the factor from the editor's entries: newer than the list's own fetch, which may still be in
  // flight when an entry is added or removed
  const [editedScale, setEditedScale] = useState<Record<number, number>>({})
  const [toast, setToast] = useState<string | null>(null)
  const dbcs = useResource(listDbcs, [])

  useEffect(() => {
    document.title = 'Cars · CANStream'
  }, [])

  useEffect(() => {
    let live = true
    setCars({ status: 'loading' })
    listVehicles().then(
      (list) => live && setCars({ status: 'ready', cars: list }),
      (e: unknown) => live && !(e instanceof SignedOut) && setCars({ status: 'error', error: e as ApiError }),
    )
    return () => {
      live = false
    }
  }, [attempt])

  const ids = cars.status === 'ready' ? cars.cars.map((c) => c.id).join(',') : ''
  useEffect(() => {
    if (!ids) return
    let live = true
    const failed = (e: unknown) => live && !(e instanceof SignedOut)
    for (const carId of ids.split(',').map(Number)) {
      listSessions({ limit: 1, offset: 0, vehicleId: carId }).then(
        (drives) => live && setLastDrive((x) => ({ ...x, [carId]: drives[0]?.started_at ?? null })),
        (e: unknown) => failed(e) && setLastDrive((x) => ({ ...x, [carId]: 'error' })),
      )
      listRoadScales(carId).then(
        (scales) => live && setListedScale((x) => ({ ...x, [carId]: RS.scaleAt(scales) })),
        (e: unknown) => failed(e) && setListedScale((x) => ({ ...x, [carId]: 'error' })),
      )
    }
    return () => {
      live = false
    }
  }, [ids])

  const onSaved = useCallback((car: Vehicle) => {
    setCars((c) => c.status === 'ready' ? { status: 'ready', cars: [...c.cars.filter((x) => x.id !== car.id), car].sort(byName) } : c)
    setToast(`Saved ${car.name}`)
  }, [])
  const onDeleted = useCallback((car: Vehicle) => {
    setCars((c) => c.status === 'ready' ? { status: 'ready', cars: c.cars.filter((x) => x.id !== car.id) } : c)
    setToast(`Deleted ${car.name}`)
  }, [])
  const onScales = useCallback((carId: number, scales: RS.RoadScale[]) => {
    setEditedScale((x) => ({ ...x, [carId]: RS.scaleAt(scales) }))
  }, [])

  const car = cars.status === 'ready' && carId !== null ? cars.cars.find((c) => c.id === carId) : undefined

  return (
    <>
      <div className="page-head">
        <h1>Cars</h1>
        <Link className="btn primary" to="/cars/new">Add a car</Link>
      </div>
      <div className="two-pane">
        <nav className="card list-pane" aria-label="Your cars">
          {cars.status === 'loading' && <Loading what="your cars" />}
          {cars.status === 'error' && (
            <ErrorState title="Couldn't load your cars" message={cars.error.message} onRetry={() => setAttempt((n) => n + 1)} />
          )}
          {cars.status === 'ready' && cars.cars.length === 0 && (
            <Empty title="No cars yet">
              <div>Add one to pick its DBC and CAN filter, here or in the app.</div>
            </Empty>
          )}
          {cars.status === 'ready' && cars.cars.length > 0 && (
            <ul className="pick-list">
              {cars.cars.map((c) => (
                <li key={c.id}>
                  <NavLink to={`/cars/${c.id}`}>
                    <strong>{c.name}</strong>
                    <span className="sub">{carLine(c) || 'No year, make or model'}</span>
                    <span className="sub">{extrasLine(editedScale[c.id] ?? listedScale[c.id], lastDrive[c.id])}</span>
                  </NavLink>
                </li>
              ))}
            </ul>
          )}
        </nav>
        <section className="card editor-pane">
          {isNew ? (
            <CarEditor key="new" car={null} dbcs={dbcs} onSaved={onSaved} onDeleted={onDeleted} onScales={onScales} />
          ) : carId === null ? (
            cars.status === 'ready' && cars.cars.length > 0 && <Empty title="Pick a car">Its details, DBC, CAN filter and road scale show here.</Empty>
          ) : cars.status === 'loading' ? (
            <Loading what="the car" />
          ) : cars.status === 'ready' && !car ? (
            <Empty title="No such car">It may have been deleted. <Link to="/cars">Back to your cars</Link></Empty>
          ) : car ? (
            <CarEditor key={car.id} car={car} dbcs={dbcs} onSaved={onSaved} onDeleted={onDeleted} onScales={onScales} />
          ) : null}
        </section>
      </div>
      {toast && <Toast message={toast} onDone={() => setToast(null)} />}
    </>
  )
}

function carLine(c: Pick<Vehicle, 'year' | 'make' | 'model'>): string {
  return [c.year, c.make, c.model].filter((x) => x !== null && x !== '').join(' ')
}

function extrasLine(scale: Loaded<number>, drive: Loaded<string | null>): string {
  const s = scale === undefined ? 'Road scale …' : scale === 'error' ? "Couldn't load its road scale" : `Road scale ×${scaleText(scale)}`
  const d = drive === undefined ? '…' : drive === 'error' ? "Couldn't load its drives" : drive ? `Last drive ${dateText(drive)}` : 'No drives yet'
  return `${s} · ${d}`
}

/** The form's text, as typed. */
interface Draft {
  name: string
  year: string
  make: string
  model: string
  dbc_id: number | null
  filter: string
  notes: string
}

const toDraft = (c: Vehicle | null): Draft => ({
  name: c?.name ?? '',
  year: c?.year == null ? '' : String(c.year),
  make: c?.make ?? '',
  model: c?.model ?? '',
  dbc_id: c?.dbc_id ?? null,
  filter: c ? formatFilter(c.can_filter) : '',
  notes: c?.notes ?? '',
})

type FieldName = 'name' | 'year' | 'make' | 'model' | 'dbc_id' | 'can_filter' | 'notes'

/** The draft as the registry takes it, or each field's reason it can't be sent (the same limits as VehicleIn). */
function validate(d: Draft): { body: VehicleIn; errors?: undefined } | { body?: undefined; errors: Partial<Record<FieldName, string>> } {
  const errors: Partial<Record<FieldName, string>> = {}
  const name = d.name.trim()
  if (!name) errors.name = 'Give the car a name'
  else if (name.length > 200) errors.name = 'At most 200 characters'
  const yearText = d.year.trim()
  const year = yearText ? Number(yearText) : null
  if (year !== null && !(Number.isInteger(year) && year >= 1900 && year <= 2100)) errors.year = 'A year from 1900 to 2100'
  if (d.make.trim().length > 100) errors.make = 'At most 100 characters'
  if (d.model.trim().length > 100) errors.model = 'At most 100 characters'
  const filter = parseFilter(d.filter)
  if (filter.error) errors.can_filter = filter.error
  if (Object.keys(errors).length || !filter.ids) return { errors }
  const orNull = (s: string) => s.trim() || null
  return {
    body: {
      name, year, make: orNull(d.make), model: orNull(d.model), can_filter: filter.ids, dbc_id: d.dbc_id,
      notes: d.notes.trim() ? d.notes : null,
    },
  }
}

/** Whether the draft would change the saved car (a new car: whether anything is typed). */
function changed(d: Draft, car: Vehicle | null): boolean {
  const saved = toDraft(car)
  const filterChanged = (() => {
    const p = parseFilter(d.filter)
    return p.ids ? formatFilter(p.ids) !== saved.filter : true
  })()
  return filterChanged || d.dbc_id !== saved.dbc_id || d.name.trim() !== saved.name || d.year.trim() !== saved.year
    || d.make.trim() !== saved.make || d.model.trim() !== saved.model || (d.notes.trim() ? d.notes : '') !== saved.notes
}

function CarEditor(props: {
  car: Vehicle | null
  dbcs: Resource<DbcChoice[]>
  onSaved: (car: Vehicle) => void
  onDeleted: (car: Vehicle) => void
  onScales: (carId: number, scales: RS.RoadScale[]) => void
}) {
  const { car, dbcs } = props
  const navigate = useNavigate()
  // a save or delete can land after the user has left: only the editor still on screen moves them
  const shown = useRef(true)
  useEffect(() => {
    shown.current = true
    return () => {
      shown.current = false
    }
  }, [])
  const [draft, setDraft] = useState<Draft>(() => toDraft(car))
  const [touched, setTouched] = useState<Partial<Record<FieldName, boolean>>>({})
  const [attempted, setAttempted] = useState(false)
  const [saving, setSaving] = useState(false)
  const [serverErrors, setServerErrors] = useState<Partial<Record<FieldName, string>>>({})
  const [formError, setFormError] = useState<string | null>(null)
  const [deleting, setDeleting] = useState<{ busy: boolean; error: string | null } | null>(null)

  const dirty = changed(draft, car)
  const checked = validate(draft)
  const errorOf = (f: FieldName) => serverErrors[f] ?? ((touched[f] || attempted) ? checked.errors?.[f] : undefined)

  // leaving with unsaved changes (another car, another page) asks first; a ref, so the check sees
  // the save that has just finished rather than the render before it
  const dirtyRef = useRef(dirty)
  dirtyRef.current = dirty && !saving
  const blocker = useBlocker(({ currentLocation, nextLocation }) =>
    dirtyRef.current && currentLocation.pathname !== nextLocation.pathname)
  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => {
      if (dirtyRef.current) e.preventDefault()
    }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [])

  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => {
    setDraft((d) => ({ ...d, [k]: v }))
    const field = (k === 'filter' ? 'can_filter' : k) as FieldName
    setServerErrors((s) => ({ ...s, [field]: undefined }))
    setFormError(null)
  }
  const blur = (f: FieldName) => () => setTouched((t) => ({ ...t, [f]: true }))

  const save = () => {
    setAttempted(true)
    if (!checked.body) return
    setSaving(true)
    setFormError(null)
    const done = car ? updateVehicle(car.id, checked.body) : createVehicle(checked.body)
    done.then(
      (saved) => {
        dirtyRef.current = false
        setSaving(false)
        props.onSaved(saved)
        if (car) {
          setDraft(toDraft(saved))
          setTouched({})
          setAttempted(false)
        } else if (shown.current) {
          navigate(`/cars/${saved.id}`, { replace: true })
        }
      },
      (e: unknown) => {
        setSaving(false)
        if (e instanceof SignedOut) return
        if (e instanceof ApiError && e.message === 'unknown dbc_id') {
          setServerErrors({ dbc_id: "That DBC isn't on the server any more. Pick another." })
        } else if (e instanceof ApiError && Object.keys(e.fields).length) {
          setServerErrors(e.fields as Partial<Record<FieldName, string>>)
          setFormError('The server refused the save: see the fields marked.')
        } else {
          setFormError(`Couldn't save: ${describe(e)}`)
        }
      },
    )
  }

  const remove = () => {
    if (!car) return
    setDeleting({ busy: true, error: null })
    deleteVehicle(car.id).then(
      () => {
        dirtyRef.current = false
        props.onDeleted(car)
        if (shown.current) navigate('/cars', { replace: true })
      },
      (e: unknown) => !(e instanceof SignedOut) && setDeleting({ busy: false, error: describe(e) }),
    )
  }

  const dbcOptions = useMemo<Option<number | null>[]>(() => {
    const list = dbcs.status === 'ready' ? dbcs.data : []
    const opts: Option<number | null>[] = [{ value: null, label: 'None' }, ...list.map((d) => ({ value: d.id, label: d.name }))]
    // until the list loads (or if it failed), the car's own DBC still has a name to show
    if (draft.dbc_id !== null && !list.some((d) => d.id === draft.dbc_id)) opts.push({ value: draft.dbc_id, label: `DBC ${draft.dbc_id}` })
    return opts
  }, [dbcs, draft.dbc_id])
  const dbcNotes = dbcs.status === 'ready' ? dbcs.data.find((d) => d.id === draft.dbc_id)?.notes : null

  const text = (f: 'name' | 'make' | 'model' | 'year', label: string, extra?: { inputMode?: 'numeric'; placeholder?: string }) => (
    <Field label={label} error={errorOf(f)}>
      {(p) => (
        <input {...p} value={draft[f]} onChange={(e) => set(f, e.target.value)} onBlur={blur(f)} disabled={saving}
          inputMode={extra?.inputMode} placeholder={extra?.placeholder} />
      )}
    </Field>
  )

  return (
    <div className="editor">
      <div className="editor-head">
        <h2>{car ? car.name : 'New car'}</h2>
        {car && <Link to={`/?car=${car.id}`}>Its drives</Link>}
      </div>

      <form className="form-grid" onSubmit={(e) => { e.preventDefault(); save() }} noValidate>
        {text('name', 'Name', { placeholder: 'Impala' })}
        {text('year', 'Year', { inputMode: 'numeric' })}
        {text('make', 'Make')}
        {text('model', 'Model')}

        <div className="field wide">
          <Combobox label="DBC (how its CAN data is decoded)" options={dbcOptions} value={draft.dbc_id}
            onChange={(v) => set('dbc_id', v)} disabled={saving} />
          {errorOf('dbc_id') && <div className="field-error">{errorOf('dbc_id')}</div>}
          {dbcs.status === 'error' && (
            <div className="field-error">
              Couldn't load the DBC list: {dbcs.error.message} <button type="button" className="btn small" onClick={dbcs.reload}>Try again</button>
            </div>
          )}
          {dbcNotes && <div className="help dbc-notes">{dbcNotes}</div>}
          <div className="help">
            Search the DBCs on the server. None? Drives still record, without decoded signals. A change applies to drives
            recorded after it.
          </div>
        </div>

        <Field className="wide" label="CAN filter" error={errorOf('can_filter')}
          help="Hex ids, separated by commas or spaces, as the app takes them. The dongle sends only these; empty sends everything. A change reaches the dongle when this car is next picked in the app.">
          {(p) => (
            <input {...p} value={draft.filter} onChange={(e) => set('filter', e.target.value)} onBlur={blur('can_filter')}
              disabled={saving} placeholder="Empty: every id" spellCheck={false} />
          )}
        </Field>

        <Field className="wide" label="Notes" error={errorOf('notes')}>
          {(p) => <textarea {...p} rows={3} value={draft.notes} onChange={(e) => set('notes', e.target.value)} disabled={saving} />}
        </Field>

        <div className={`save-bar wide ${dirty ? 'dirty' : ''}`}>
          <span className="muted" role="status">{saving ? 'Saving…' : dirty ? 'Unsaved changes' : car ? 'All changes saved' : ''}</span>
          {formError && <span className="field-error" role="alert">{formError}</span>}
          {dirty && car && (
            <button type="button" className="btn" disabled={saving} onClick={() => {
              setDraft(toDraft(car))
              setServerErrors({})
              setFormError(null)
              setTouched({})
              setAttempted(false)
            }}>Discard</button>
          )}
          <button type="submit" className="btn primary" disabled={saving || !dirty}>{car ? 'Save' : 'Add car'}</button>
        </div>
      </form>

      {car && <RoadScales car={car} onScales={props.onScales} />}
      {car && <CarSharing car={car} />}

      {car && (
        <div className="danger-zone">
          <button className="btn danger" onClick={() => setDeleting({ busy: false, error: null })}>Delete car…</button>
        </div>
      )}

      {deleting && car && (
        <ConfirmDialog title={`Delete ${car.name}?`} confirmLabel="Delete car" busy={deleting.busy} error={deleting.error}
          onConfirm={remove} onCancel={() => setDeleting(null)}>
          <p>
            Its road-scale entries and its shares are deleted with it: people it's shared with stop seeing its drives.
            Its drives stay; their road levels go back to ×1 when they're next re-rated.
          </p>
        </ConfirmDialog>
      )}

      {blocker.state === 'blocked' && (
        <ConfirmDialog title="Discard your changes?" confirmLabel="Discard" busy={false} error={null}
          onConfirm={() => blocker.proceed()} onCancel={() => blocker.reset()}>
          <p>{car ? `${car.name} has` : 'The new car has'} unsaved changes. Leaving now drops them.</p>
        </ConfirmDialog>
      )}
    </div>
  )
}

/** The car's road-scale entries: newest first, the ×1 baseline under them, and a row to add or change one. */
function RoadScales({ car, onScales }: { car: Vehicle; onScales: (carId: number, scales: RS.RoadScale[]) => void }) {
  const scales = useResource(() => listRoadScales(car.id), [car.id])
  const [list, setList] = useState<RS.RoadScale[] | null>(null)
  const [factor, setFactor] = useState('')
  const [from, setFrom] = useState(RS.today)
  const [note, setNote] = useState('')
  const [attempted, setAttempted] = useState(false)
  const [busy, setBusy] = useState(false)
  const [errors, setErrors] = useState<{ scale?: string; valid_from?: string; note?: string; form?: string }>({})
  const [removing, setRemoving] = useState<{ entry: RS.RoadScale; busy: boolean; error: string | null } | null>(null)

  // the loaded list itself, not the resource: that is a new object every render, and would put the
  // loaded list back over each change made here
  const loaded = scales.status === 'ready' ? scales.data : null
  useEffect(() => {
    if (loaded) setList(loaded)
  }, [loaded])

  const shown = list ?? []
  const f = RS.parseFactor(factor)
  const validFrom = RS.fromDate(from)
  const existing = validFrom ? RS.entryAt(shown, validFrom) : undefined
  const local = {
    scale: factor.trim() || attempted ? f.error : undefined,
    valid_from: validFrom ? undefined : 'Pick a date',
    note: note.length > 500 ? 'At most 500 characters' : undefined,
  }

  const applied = (next: RS.RoadScale[]) => {
    setList(next)
    onScales(car.id, next)
  }

  const add = () => {
    setAttempted(true)
    if (f.value === undefined || !validFrom || local.note) return
    setBusy(true)
    setErrors({})
    setRoadScale(car.id, { valid_from: validFrom, scale: f.value, note: note.trim() || null }).then(
      (next) => {
        setBusy(false)
        applied(next)
        setFactor('')
        setNote('')
        setAttempted(false)
      },
      (e: unknown) => {
        setBusy(false)
        if (e instanceof SignedOut) return
        const fields = e instanceof ApiError ? e.fields : {}
        setErrors(Object.keys(fields).length ? fields : { form: `Couldn't save the entry: ${describe(e)}` })
      },
    )
  }

  const remove = () => {
    if (!removing) return
    setRemoving({ ...removing, busy: true, error: null })
    deleteRoadScale(car.id, removing.entry.id).then(
      (next) => {
        applied(next)
        setRemoving(null)
      },
      (e: unknown) => !(e instanceof SignedOut) && setRemoving((r) => r && { ...r, busy: false, error: describe(e) }),
    )
  }

  return (
    <section className="road-scales" aria-labelledby="road-scale-title">
      <h3 id="road-scale-title">Road scale</h3>
      <p className="muted">
        Multiplies this car's jolts so its road levels and hits match the baseline car (×1). A drive uses the latest
        entry from on or before its start.
      </p>
      {scales.status === 'loading' && list === null && <Loading what="road scales" />}
      {scales.status === 'error' && list === null && (
        <ErrorState title="Couldn't load the road scales" message={scales.error.message} onRetry={scales.reload} />
      )}
      {list !== null && (
        <table className="scales">
          <thead>
            <tr><th>Factor</th><th>From</th><th>Note</th><th><span className="sr-only">Remove</span></th></tr>
          </thead>
          <tbody>
            {[...shown].reverse().map((s) => (
              <tr key={s.id}>
                <td>×{scaleText(s.scale)}</td>
                <td>{RS.sinceText(s.valid_from)}</td>
                <td>{s.note}</td>
                <td className="right">
                  <button className="btn small danger" onClick={() => setRemoving({ entry: s, busy: false, error: null })}>Remove…</button>
                </td>
              </tr>
            ))}
            <tr className="baseline">
              <td>×1</td><td>{shown.length ? 'Before that' : 'Always'}</td><td>Baseline</td><td />
            </tr>
          </tbody>
        </table>
      )}

      {list !== null && (
        <form className="scale-add" onSubmit={(e) => { e.preventDefault(); add() }} noValidate>
          <Field label="Factor" error={errors.scale ?? local.scale}>
            {(p) => <input {...p} value={factor} onChange={(e) => { setFactor(e.target.value); setErrors({}) }} inputMode="decimal"
              placeholder={`${RS.MIN} to ${RS.MAX}`} disabled={busy} />}
          </Field>
          <Field label="From" error={errors.valid_from ?? local.valid_from}>
            {(p) => <input {...p} type="date" value={from} onChange={(e) => { setFrom(e.target.value); setErrors({}) }} disabled={busy} />}
          </Field>
          <Field label="Note" error={errors.note ?? local.note}>
            {(p) => <input {...p} value={note} onChange={(e) => { setNote(e.target.value); setErrors({}) }} placeholder="Optional" disabled={busy} />}
          </Field>
          <button type="submit" className="btn" disabled={busy}>
            {busy ? 'Saving…' : existing ? `Change ×${scaleText(existing.scale)}` : 'Add'}
          </button>
        </form>
      )}
      {errors.form && <div className="field-error" role="alert">{errors.form}</div>}
      {list !== null && (
        <p className="help">
          {existing ? 'That day already has an entry: saving changes it. ' : ''}
          Adding, changing or removing an entry re-rates this car's drives from that date within a couple of minutes.
        </p>
      )}

      {removing && (
        <ConfirmDialog title={`Remove ×${scaleText(removing.entry.scale)} from ${RS.sinceText(removing.entry.valid_from)}?`}
          confirmLabel="Remove" busyLabel="Removing…" busy={removing.busy} error={removing.error}
          onConfirm={remove} onCancel={() => setRemoving(null)}>
          <p>Drives from then on use the entry before it (or ×1), and are re-rated within a couple of minutes.</p>
        </ConfirmDialog>
      )}
    </section>
  )
}

/** Who sees every drive of the car (past and new), with Remove; Share opens the Share dialog for the car. */
function CarSharing({ car }: { car: Vehicle }) {
  const shares = useResource(listShares, [])
  const [fresh, setFresh] = useState<Share[] | null>(null)
  const [sharing, setSharing] = useState(false)
  const [removing, setRemoving] = useState<Share | null>(null)
  const [refreshError, setRefreshError] = useState<string | null>(null)
  const all = fresh ?? (shares.status === 'ready' ? shares.data.by_me : null)
  const mine = all?.filter((s) => s.kind === 'car' && s.vehicle_id === car.id) ?? null
  const refresh = useCallback(() => {
    listShares().then(
      (x) => {
        setFresh(x.by_me)
        setRefreshError(null)
      },
      (e: unknown) => !(e instanceof SignedOut) && setRefreshError(e instanceof ApiError ? e.message : String(e)),
    )
  }, [])

  return (
    <section className="road-scales" aria-labelledby="car-sharing-title">
      <div className="map-head">
        <h3 id="car-sharing-title">Sharing</h3>
        <button className="btn small" onClick={() => setSharing(true)}>Share</button>
      </div>
      <p className="muted">People who see every drive of {car.name}, past and new. <Link to="/sharing">Everything you share</Link></p>
      {shares.status === 'loading' && !fresh && <Loading what="who it's shared with" />}
      {shares.status === 'error' && !fresh && (
        <ErrorState title="Couldn't load who it's shared with" message={shares.error.message} onRetry={shares.reload} />
      )}
      {refreshError && <div className="field-error" role="alert">Couldn't refresh the list: {refreshError}</div>}
      {mine && mine.length === 0 && <p>Not shared with anyone.</p>}
      {mine && mine.length > 0 && (
        <ul className="people">
          {mine.map((s) => (
            <li key={s.id}>
              <span><strong>{s.grantee.name}</strong>{s.grantee.email && <span className="sub">{s.grantee.email}</span>}</span>
              <span className="muted">
                {s.include_live && <span className="pill">Live</span>} {s.active ? `Ends: ${endsText(s)}` : endsText(s)}
              </span>
              <button className="btn small danger" onClick={() => setRemoving(s)}>Remove</button>
            </li>
          ))}
        </ul>
      )}
      {sharing && (
        <ShareDialog target={{ kind: 'car', vehicleId: car.id, vehicleName: car.name }} onClose={() => setSharing(false)}
          onChanged={refresh} />
      )}
      {removing && (
        <RemoveShare share={removing} onCancel={() => setRemoving(null)} onDone={() => { setRemoving(null); refresh() }} />
      )}
    </section>
  )
}
