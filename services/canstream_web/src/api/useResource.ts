import { useCallback, useEffect, useRef, useState } from 'react'

import { SignedOut } from '../auth/session'
import { ApiError } from './client'

type State<T> = { status: 'loading' } | { status: 'error'; error: ApiError } | { status: 'ready'; data: T }

export type Resource<T> = State<T> & {
  /** Load it again from the start, showing that it loads. */
  reload: () => void
  /** Load it again in place: what is on screen (the data, or why there is none) stays until the
   *  answer comes, and stays when the call fails, unless the answer is that the thing is gone (404). */
  refresh: () => void
}

/** One API read for a page: loading, then the data or an error with a retry. A call that finds the
 *  sign-in ended stays "loading": the app is on its way to the sign-in page. */
export function useResource<T>(load: () => Promise<T>, deps: unknown[]): Resource<T> {
  const [state, setState] = useState<State<T>>({ status: 'loading' })
  const loadRef = useRef(load)
  loadRef.current = load
  // only the newest call's answer counts, whichever arrives last
  const latest = useRef(0)

  const run = useCallback((inPlace: boolean) => {
    const mine = ++latest.current
    if (!inPlace) setState({ status: 'loading' })
    loadRef.current().then(
      (data) => mine === latest.current && setState({ status: 'ready', data }),
      (e: unknown) => {
        if (mine !== latest.current || e instanceof SignedOut) return
        const error = e instanceof ApiError ? e : new ApiError(0, String(e))
        setState((s) => (inPlace && s.status !== 'loading' && error.status !== 404 ? s : { status: 'error', error }))
      },
    )
  }, [])
  const reload = useCallback(() => run(false), [run])
  const refresh = useCallback(() => run(true), [run])

  useEffect(() => {
    run(false)
    return () => {
      latest.current++
    }
  }, [run, ...deps])

  return { ...state, reload, refresh }
}
