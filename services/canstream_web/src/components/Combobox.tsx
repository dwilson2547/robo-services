import { useId, useMemo, useRef, useState } from 'react'

export interface Option<T> {
  value: T
  label: string
}

/** A searchable pick-one list: type to filter, arrows to move, Enter to choose, Escape to back out. */
export function Combobox<T>(props: {
  label: string
  options: Option<T>[]
  value: T
  onChange: (value: T) => void
  disabled?: boolean
}) {
  const id = useId()
  const selected = props.options.find((o) => o.value === props.value)
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase()
    return q ? props.options.filter((o) => o.label.toLowerCase().includes(q)) : props.options
  }, [props.options, query])

  const close = () => {
    setOpen(false)
    setQuery('')
  }
  const choose = (o: Option<T>) => {
    props.onChange(o.value)
    close()
  }

  return (
    <div className="combo">
      <label htmlFor={`${id}-input`}>{props.label}</label>
      <input
        id={`${id}-input`}
        ref={inputRef}
        role="combobox"
        aria-expanded={open}
        aria-controls={`${id}-list`}
        aria-autocomplete="list"
        aria-activedescendant={open && shown[active] ? `${id}-opt-${active}` : undefined}
        autoComplete="off"
        disabled={props.disabled}
        value={open ? query : selected?.label ?? ''}
        placeholder={open ? selected?.label : undefined}
        onFocus={() => {
          setOpen(true)
          setActive(Math.max(0, props.options.findIndex((o) => o.value === props.value)))
        }}
        onBlur={close}
        onChange={(e) => {
          setQuery(e.target.value)
          setActive(0)
          setOpen(true)
        }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') {
            e.preventDefault()
            setOpen(true)
            setActive((a) => Math.min(shown.length - 1, a + 1))
          } else if (e.key === 'ArrowUp') {
            e.preventDefault()
            setActive((a) => Math.max(0, a - 1))
          } else if (e.key === 'Enter' && open && shown[active]) {
            e.preventDefault()
            choose(shown[active])
            inputRef.current?.blur()
          } else if (e.key === 'Escape') {
            close()
            inputRef.current?.blur()
          }
        }}
      />
      {open && (
        <ul id={`${id}-list`} role="listbox" aria-label={props.label}>
          {shown.length === 0 && <li className="empty">No match</li>}
          {shown.map((o, i) => (
            <li
              key={String(o.value)}
              id={`${id}-opt-${i}`}
              role="option"
              aria-selected={i === active}
              // mousedown, not click: it lands before the input's blur closes the list
              onMouseDown={(e) => {
                e.preventDefault()
                choose(o)
                inputRef.current?.blur()
              }}
              onMouseEnter={() => setActive(i)}
            >
              {o.label}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
