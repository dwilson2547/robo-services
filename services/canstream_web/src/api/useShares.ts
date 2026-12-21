import { useCallback, useRef, useState } from 'react'

import { SignedOut } from '../auth/session'
import { ApiError, type Shares, listShares } from './client'
import { useResource } from './useResource'

/**
 * What you share and what is shared with you. `refresh` reloads the lists in place after a change:
 * the old ones stay on screen meanwhile, and stay if it fails, with `refreshError` saying why.
 */
export function useShares() {
  const first = useResource(listShares, [])
  const [fresh, setFresh] = useState<Shares | null>(null)
  const [refreshError, setRefreshError] = useState<string | null>(null)

  // two changes in a row: only the later refresh's answer counts, whichever arrives last
  const latest = useRef(0)

  const refresh = useCallback(() => {
    const mine = ++latest.current
    listShares().then(
      (s) => {
        if (mine !== latest.current) return
        setFresh(s)
        setRefreshError(null)
      },
      (e: unknown) => {
        if (mine === latest.current && !(e instanceof SignedOut)) setRefreshError(e instanceof ApiError ? e.message : String(e))
      },
    )
  }, [])

  return {
    data: fresh ?? (first.status === 'ready' ? first.data : null),
    /** why the first load failed, until a refresh works */
    error: !fresh && first.status === 'error' ? first.error : null,
    reload: first.reload,
    refresh,
    refreshError,
  }
}
