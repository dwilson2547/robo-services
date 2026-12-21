import { type CSSProperties, Fragment, type ReactNode } from 'react'

/** A row of a label/value list: its key, label and value. */
export type Line = [key: string, label: ReactNode, value: ReactNode]

export function Lines({ rows, numeric = false, style }: { rows: Line[]; numeric?: boolean; style?: CSSProperties }) {
  return (
    <dl className="lines" style={style}>
      {rows.map(([key, label, value]) => (
        <Fragment key={key}><dt>{label}</dt><dd className={numeric ? 'num' : undefined}>{value}</dd></Fragment>
      ))}
    </dl>
  )
}
