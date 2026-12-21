// What the line charts over a drive's seconds share: the line itself and a width that follows the page.

import { type RefObject, useEffect, useRef, useState } from 'react'

import { MAX_GAP_S, type Readings } from './track'

/** An SVG path through one reading, broken where it is missing or its seconds are more than MAX_GAP_S apart. */
export function linePath<T extends Readings>(
  points: T[], value: (p: T) => number | null, x: (s: number) => number, y: (v: number) => number,
): string {
  let d = ''
  let prev: T | null = null
  for (const p of points) {
    const v = value(p)
    if (v === null) {
      prev = null
      continue
    }
    const joined = prev !== null && p.s - prev.s <= MAX_GAP_S
    d += `${joined ? 'L' : 'M'}${x(p.s).toFixed(1)},${y(v).toFixed(1)}`
    prev = p
  }
  return d
}

/** An element's width as the page is resized, never less than `least`: the box to measure, and its width. */
export function useWidth(least: number): [RefObject<HTMLDivElement>, number] {
  const box = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(900)
  useEffect(() => {
    const el = box.current
    if (!el) return
    const ro = new ResizeObserver(([entry]) => setWidth(Math.max(least, Math.round(entry.contentRect.width))))
    ro.observe(el)
    return () => ro.disconnect()
  }, [least])
  return [box, width]
}
