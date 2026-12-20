import { useMemo } from 'react'

import { fitToBox, outlineLines } from '../lib/outline'

/** A track's shape as a small picture, north up (the app's OutlineThumbnail). */
export function TrackOutline({ geometry, size = 64 }: { geometry: unknown; size?: number }) {
  const lines = useMemo(() => fitToBox(outlineLines(geometry), size, size, 6), [geometry, size])
  return (
    <svg className="outline" width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden="true">
      {lines.map((pts, i) => <polyline key={i} points={pts} />)}
    </svg>
  )
}
