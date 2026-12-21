import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react'
import { NavLink, Outlet, Route, Routes, useLocation, useNavigate } from 'react-router-dom'

import { type Me, getMe, setSignedOutHandler } from './api/client'
import { RecordingContext, useRecordingWatch } from './api/useRecording'
import { useResource } from './api/useResource'
import {
  SignInFailed, isSignedIn, onSignInChange, secondsSinceSignIn, signIn, signOut, completeSignIn,
} from './auth/session'
import { ErrorState, Loading } from './components/States'
import { getUnits, saveUnits, type Units } from './lib/units'
import { CarsPage } from './pages/CarsPage'
import { DrivePage } from './pages/DrivePage'
import { DrivesPage } from './pages/DrivesPage'
import { SettingsPage } from './pages/SettingsPage'
import { SharingPage } from './pages/SharingPage'
import { FindTracksPage, TrackPage, TracksPage } from './pages/TracksPage'

interface Viewer {
  me: Me
  units: Units
  setUnits: (u: Units) => void
  /** Signs out here and shows the signed-out prompt. */
  signOut: () => Promise<void>
}

const ViewerContext = createContext<Viewer | null>(null)

export function useViewer(): Viewer {
  const v = useContext(ViewerContext)
  if (!v) throw new Error('useViewer outside the signed-in layout')
  return v
}

export default function App() {
  return (
    <Routes>
      <Route path="/callback" element={<CallbackPage />} />
      <Route element={<SignedInLayout />}>
        <Route index element={<DrivesPage />} />
        <Route path="drives/:id" element={<DrivePage />} />
        <Route path="cars" element={<CarsPage />} />
        <Route path="cars/new" element={<CarsPage isNew />} />
        <Route path="cars/:id" element={<CarsPage />} />
        <Route path="tracks" element={<TracksPage />} />
        <Route path="tracks/find" element={<FindTracksPage />} />
        <Route path="tracks/:id" element={<TrackPage />} />
        <Route path="sharing" element={<SharingPage />} />
        <Route path="settings" element={<SettingsPage />} />
        <Route path="*" element={<NotFound />} />
      </Route>
    </Routes>
  )
}

/** Why the user is looking at a sign-in prompt rather than being sent straight to sign in. */
type Gate = 'ok' | 'signed-out' | 'ended-elsewhere' | 'loop'

/**
 * Everything but /callback is behind the sign-in. Signed out, the user goes straight to the sign-in
 * server and comes back to the same page. An explicit sign-out (here or in another tab) stops at a
 * prompt instead, and so does a sign-in that ends again within a minute of finishing, so a broken
 * sign-in can't loop.
 */
function SignedInLayout() {
  const location = useLocation()
  const here = location.pathname + location.search
  const hereRef = useRef(here)
  hereRef.current = here
  const [gate, setGate] = useState<Gate>('ok')

  const ended = useCallback(() => {
    const since = secondsSinceSignIn()
    if (since !== null && since < 60) setGate('loop')
    else void signIn(hereRef.current)
  }, [])

  useEffect(() => {
    setSignedOutHandler(ended)
    return onSignInChange((signedIn) => setGate(signedIn ? 'ok' : 'ended-elsewhere'))
  }, [ended])

  const signedIn = isSignedIn()
  useEffect(() => {
    if (!signedIn && gate === 'ok') void signIn(hereRef.current)
  }, [signedIn, gate])

  if (gate !== 'ok') return <SignInPrompt gate={gate} returnTo={here} />
  if (!signedIn) return <main><Loading what="sign-in" /></main>
  return <SignedInShell onSignedOut={() => setGate('signed-out')} />
}

function SignedInShell({ onSignedOut }: { onSignedOut: () => void }) {
  const me = useResource(getMe, [])
  const [units, setUnitsState] = useState(getUnits)
  const setUnits = useCallback((u: Units) => {
    saveUnits(u)
    setUnitsState(u)
  }, [])
  const signOutHere = useCallback(() => signOut().then(onSignedOut), [onSignedOut])
  if (me.status === 'loading') return <main><Loading what="your account" /></main>
  if (me.status === 'error') {
    return <main><ErrorState title="Can't reach CANStream" message={me.error.message} onRetry={me.reload} /></main>
  }
  return (
    <ViewerContext.Provider value={{ me: me.data, units, setUnits, signOut: signOutHere }}>
      <SignedInPages me={me.data} onSignOut={signOutHere} />
    </ViewerContext.Provider>
  )
}

/** The top bar and the page under it, both told of the drives being recorded. */
function SignedInPages({ me, onSignOut }: { me: Me; onSignOut: () => Promise<void> }) {
  const recording = useRecordingWatch()
  return (
    <RecordingContext.Provider value={recording}>
      <TopBar me={me} isLive={recording.drives.length > 0} onSignOut={onSignOut} />
      <main>
        <Outlet />
      </main>
    </RecordingContext.Provider>
  )
}

function TopBar({ me, isLive, onSignOut }: { me: Me; isLive: boolean; onSignOut: () => Promise<void> }) {
  const { pathname } = useLocation()
  const [open, setOpen] = useState(false)
  const menu = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const close = (e: MouseEvent) => {
      if (!menu.current?.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', close)
    return () => document.removeEventListener('mousedown', close)
  }, [open])
  return (
    <header className="topbar">
      <NavLink to="/" className="brand">CAN<span>Stream</span></NavLink>
      <nav className="nav" aria-label="Main">
        <NavLink to="/" end className={({ isActive }) => (isActive || pathname.startsWith('/drives/') ? 'active' : '')}>
          Drives{isLive && <span className="live-dot" role="img" aria-label="live now" title="A drive is live" />}
        </NavLink>
        <NavLink to="/cars">Cars</NavLink>
        <NavLink to="/tracks">Tracks</NavLink>
        <NavLink to="/sharing">Sharing</NavLink>
        <NavLink to="/settings">Settings</NavLink>
      </nav>
      <div className="account" ref={menu}>
        <button className="btn small" aria-expanded={open} aria-haspopup="true" onClick={() => setOpen((o) => !o)}>
          {me.name}
        </button>
        {open && (
          <div className="account-menu">
            <p>{me.name}</p>
            <p className="muted">{me.email}</p>
            <button className="btn" onClick={() => void onSignOut()}>Sign out</button>
          </div>
        )}
      </div>
    </header>
  )
}

function SignInPrompt({ gate, returnTo }: { gate: Exclude<Gate, 'ok'>; returnTo: string }) {
  const text = {
    'signed-out': ["You're signed out", 'Sign in to see your drives.'],
    'ended-elsewhere': ['Signed out in another tab', 'Sign in again to carry on where you were.'],
    loop: ["Your sign-in didn't hold", 'The server ended it straight after it started. Try once more; if it keeps happening, the sign-in service needs a look.'],
  }[gate]
  return (
    <main>
      <div className="state">
        <strong>{text[0]}</strong>
        <div>{text[1]}</div>
        <button className="btn primary" onClick={() => void signIn(gate === 'signed-out' ? '/' : returnTo)}>Sign in</button>
      </div>
    </main>
  )
}

// One completion per callback URL: React's development double-run of effects would otherwise
// spend the single-use code twice.
let completing: { search: string; result: Promise<string> } | null = null

function CallbackPage() {
  const navigate = useNavigate()
  const { search } = useLocation()
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    if (completing?.search !== search) completing = { search, result: completeSignIn(search) }
    completing.result.then(
      (to) => navigate(to, { replace: true }),
      (e: unknown) => setError(e instanceof SignInFailed || e instanceof Error ? e.message : String(e)),
    )
  }, [search, navigate])
  if (error) {
    return (
      <main>
        <div className="state error" role="alert">
          <strong>Sign-in didn't finish</strong>
          <div>{error}</div>
          <button className="btn primary" onClick={() => void signIn('/')}>Sign in again</button>
        </div>
      </main>
    )
  }
  return <main><Loading what="your sign-in" /></main>
}

function NotFound() {
  return (
    <div className="state">
      <strong>Page not found</strong>
      <NavLink to="/">Go to your drives</NavLink>
    </div>
  )
}
