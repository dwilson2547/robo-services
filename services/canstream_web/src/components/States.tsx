import type { ReactNode } from 'react'

/** Something underway, in its own words. */
export function Waiting({ children }: { children: ReactNode }) {
  return (
    <div className="state" role="status">
      <span className="spinner" aria-hidden="true" /> {children}
    </div>
  )
}

export function Loading({ what }: { what: string }) {
  return <Waiting>Loading {what}…</Waiting>
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="state">
      <strong>{title}</strong>
      {children}
    </div>
  )
}

export function ErrorState({ title, message, onRetry }: { title: string; message: string; onRetry?: () => void }) {
  return (
    <div className="state error" role="alert">
      <strong>{title}</strong>
      <div>{message}</div>
      {onRetry && <button className="btn" onClick={onRetry}>Try again</button>}
    </div>
  )
}
