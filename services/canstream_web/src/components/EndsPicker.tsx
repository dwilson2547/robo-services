import { ENDS_LABELS, type Ends, todayInput } from '../lib/sharing'
import { Field } from './Field'

/** When a share ends: a choice, and the day for "at the end of a day". `keep` offers leaving it as it is. */
export function EndsPicker<T extends Ends | 'keep'>({ value, day, error, keep, onChange }: {
  value: T
  day: string
  error?: string | null
  keep?: string
  onChange: (value: T, day: string) => void
}) {
  return (
    <div className="ends-row">
      <Field label="Ends" error={error}>
        {(input) => (
          <select {...input} value={value} onChange={(e) => onChange(e.target.value as T, day)}>
            {keep && <option value="keep">{keep}</option>}
            {(Object.keys(ENDS_LABELS) as Ends[]).map((k) => <option key={k} value={k}>{ENDS_LABELS[k]}</option>)}
          </select>
        )}
      </Field>
      {value === 'date' && (
        <Field label="Day">
          {(input) => <input {...input} type="date" min={todayInput(new Date())} value={day} onChange={(e) => onChange(value, e.target.value)} />}
        </Field>
      )}
    </div>
  )
}
