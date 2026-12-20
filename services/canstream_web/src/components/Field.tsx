import { useId, type ReactNode } from 'react'

/** What a field's input needs to be labelled and described: pass it on to the input. */
export interface FieldProps {
  id: string
  'aria-invalid': boolean
  'aria-describedby': string | undefined
}

/** One form field: its label, the input (given its id and descriptions), help, and its error inline. */
export function Field(props: {
  label: string
  help?: ReactNode
  error?: string | null
  className?: string
  children: (input: FieldProps) => ReactNode
}) {
  const id = useId()
  const described = [props.help ? `${id}-help` : null, props.error ? `${id}-error` : null].filter(Boolean).join(' ')
  return (
    <div className={`field ${props.className ?? ''}`}>
      <label htmlFor={id}>{props.label}</label>
      {props.children({ id, 'aria-invalid': Boolean(props.error), 'aria-describedby': described || undefined })}
      {props.error && <div className="field-error" id={`${id}-error`}>{props.error}</div>}
      {props.help && <div className="help" id={`${id}-help`}>{props.help}</div>}
    </div>
  )
}
