import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'

import { type AppSession, listSessions } from './client'

/** How often to look for drives being recorded while the tab is in view. */
const LOOK_EVERY_MS = 20_000
/** More drives than this at once don't happen. */
const MOST = 50

/** The drives being recorded right now that the viewer may watch: their own and those shared with live view. */
export interface Recording {
  drives: AppSession[]
  /** Look now, e.g. because a drive has just ended. */
  refresh: () => void
}

const NONE: Recording = { drives: [], refresh: () => {} }
export const RecordingContext = createContext<Recording>(NONE)
export const useRecording = () => useContext(RecordingContext)

/** Keeps the list current for the whole signed-in site: every LOOK_EVERY_MS while the tab is in
 *  view, and when it comes back. A look that fails changes nothing; the next one is soon. */
export function useRecordingWatch(): Recording {
  const [drives, setDrives] = useState<AppSession[]>([])
  const latest = useRef(0)
  const refresh = useCallback(() => {
    const mine = ++latest.current
    listSessions({ limit: MOST, offset: 0, whose: 'all', recording: true }).then(
      (rows) => mine === latest.current && setDrives(rows),
      () => {},
    )
  }, [])

  useEffect(() => {
    const look = () => document.visibilityState === 'visible' && refresh()
    look()
    const t = window.setInterval(look, LOOK_EVERY_MS)
    document.addEventListener('visibilitychange', look)
    return () => {
      latest.current++
      window.clearInterval(t)
      document.removeEventListener('visibilitychange', look)
    }
  }, [refresh])

  return useMemo(() => ({ drives, refresh }), [drives, refresh])
}
