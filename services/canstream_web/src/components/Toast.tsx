import { useEffect } from 'react'

/** A short note at the bottom of the screen, gone after a few seconds; `action` (Undo) runs and closes it. */
export function Toast({ message, onDone, action }: {
  message: string
  onDone: () => void
  action?: { label: string; run: () => void }
}) {
  useEffect(() => {
    const t = window.setTimeout(onDone, action ? 8000 : 5000)
    return () => window.clearTimeout(t)
  }, [message, onDone, action])
  return (
    <div className="toast" role="status">
      {message}
      {action && (
        <button className="btn small" onClick={() => { action.run(); onDone() }}>{action.label}</button>
      )}
    </div>
  )
}
