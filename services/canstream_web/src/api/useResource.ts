import { useCallback, useEffect, useRef, useState } from 'react'

import { SignedOut } from '../auth/session'
import { ApiError } from './client'

export type Resource<T> =
  | { status: 'loading'; reload: () => void }
  | { status: 'error'; error: ApiError; reload: () => void }
  | { status: 'ready'; data: T; reload: () => void }

/** One API read for a page: loading, then the data or an error with a retry. A call that finds the
 *  sign-in ended stays "loading": the app is on its way to the sign-in page. */
export function useResource<T>(load: () => Promise<T>, deps: unknown[]): Resource<T> {
  const [state, setState] = useState<{ status: 'loading' } | { status: 'error'; error: ApiError } | { status: 'ready'; data: T }>(
    { status: 'loading' })
  const [attempt, setAttempt] = useState(0)
  const loadRef = useRef(load)
  loadRef.current = load
  const reload = useCallback(() => setAttempt((n) => n + 1), [])

  useEffect(() => {
    let live = true
    setState({ status: 'loading' })
    loadRef.current().then(
      (data) => live && setState({ status: 'ready', data }),
      (e: unknown) => {
        if (!live || e instanceof SignedOut) return
        setState({ status: 'error', error: e instanceof ApiError ? e : new ApiError(0, String(e)) })
      },
    )
    return () => {
      live = false
    }
  }, [...deps, attempt])

  return { ...state, reload } as Resource<T>
}
