import { useEffect, useRef, type ReactNode } from 'react'

/** A modal confirmation for a destructive action: Escape or Cancel closes it, focus starts on Cancel. */
export function ConfirmDialog(props: {
  title: string
  children: ReactNode
  confirmLabel: string
  /** shown on the confirm button while it runs; "Deleting…" by default */
  busyLabel?: string
  busy: boolean
  error: string | null
  onConfirm: () => void
  onCancel: () => void
}) {
  const cancelRef = useRef<HTMLButtonElement>(null)
  const { busy, onCancel } = props
  useEffect(() => {
    cancelRef.current?.focus()
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) onCancel()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [busy, onCancel])
  return (
    <div className="scrim" onMouseDown={(e) => e.target === e.currentTarget && !busy && onCancel()}>
      <div className="dialog" role="alertdialog" aria-modal="true" aria-labelledby="confirm-title">
        <h2 id="confirm-title">{props.title}</h2>
        <div>{props.children}</div>
        {props.error && <div className="field-error" role="alert">{props.error}</div>}
        <div className="actions">
          <button className="btn" ref={cancelRef} onClick={onCancel} disabled={busy}>Cancel</button>
          <button className="btn danger solid" onClick={props.onConfirm} disabled={busy}>
            {busy ? props.busyLabel ?? 'Deleting…' : props.confirmLabel}
          </button>
        </div>
      </div>
    </div>
  )
}
