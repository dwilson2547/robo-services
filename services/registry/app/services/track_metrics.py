"""Lap analytics for one session against its track (docs/plans/2026-12-12-corner-and-lap-metrics.md §4).

Tier 1 of pipelines.md as post-session queries in the registry, not a pipeline: one car,
one track, a few hundred 1 s rows. The s-vs-time math is analytics.py's (lap series,
delta-time, sector stats); this adds the source it never had:

- a session's vehicle_state rows (t, lat, lon and a speed) instead of the pre-sessions
  telemetry.track_position_samples the experimental /api/analytics reads;
- the s-coordinate itself: each row snapped to the track's GeoJSON geometry, arc length
  from the start line (0 there when the track has one, else from the geometry's first
  point), so a lap boundary is the s-wrap, exactly as pipelines.md's keystone wants.

Honest limits, both inherited from the track-position Flink job: nearest-segment
projection with no continuity constraint (a pinched hairpin against a neighbouring
section can snap to the wrong side), and 1 s rows (the race loggers' 10-20 Hz will
refine these numbers without changing the math).
"""

from __future__ import annotations

import dataclasses
import math
from datetime import datetime
from typing import Any

from .analytics import LapSample, LapSeries, TrackPositionRow, build_delta_trace, build_lap_series, build_segment_stats

MAX_MATCH_M = 75.0  # a fix farther than this from the course is off-track (pit lane start, GPS junk)
MIN_LAP_S = 20.0  # a wrap that fast on these track lengths is a GPS jump, not a lap
MAX_GAP_S = 10.0  # the car left the course (or the GPS did); the chunk that spans it is not a lap


def polyline(geometry: dict | None) -> list[tuple[float, float]]:
    """A track's GeoJSON as [(lon, lat), ...]: its centerline. FeatureCollection and
    Feature are unwrapped (the first geometry wins); a Polygon's outer ring is the
    course (the OSM tracks come out that way). Empty when there is nothing to drive."""
    geo: Any = geometry or {}
    if geo.get("type") == "FeatureCollection":
        geo = next((f.get("geometry") for f in geo.get("features") or [] if f.get("geometry")), {})
    elif geo.get("type") == "Feature":
        geo = geo.get("geometry") or {}
    coords = geo.get("coordinates") or []
    if geo.get("type") == "Polygon" and coords:
        coords = coords[0] or []
    if geo.get("type") in ("Polygon", "LineString"):
        return [(float(c[0]), float(c[1])) for c in coords if isinstance(c, (list, tuple)) and len(c) >= 2]
    return []


def _meters(lon1: float, lat1: float, lon2: float, lat2: float) -> float:
    r1, r2 = math.radians(lat1), math.radians(lat2)
    dlon, dlat = math.radians(lon2 - lon1), math.radians(lat2 - lat1)
    a = math.sin(dlat / 2) ** 2 + math.cos(r1) * math.cos(r2) * math.sin(dlon / 2) ** 2
    return 2 * 6_371_008.8 * math.asin(math.sqrt(a))


def _project(p: tuple[float, float], a: tuple[float, float], b: tuple[float, float]) -> tuple[float, float]:
    """The nearest point on segment a-b and the distance to it, both in flat metres
    around the segment's own latitude (a track fits in that distortion easily)."""
    lat = math.radians((a[1] + b[1]) / 2)
    k = math.cos(lat) * 111_320.0
    ax, ay = a[0] * k, a[1] * 110_574.0
    bx, by = b[0] * k, b[1] * 110_574.0
    px, py = p[0] * k, p[1] * 110_574.0
    dx, dy = bx - ax, by - ay
    t = 0.0 if dx == dy == 0 else max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)))
    x, y = ax + t * dx, ay + t * dy
    return math.hypot(px - x, py - y), t


class Course:
    """A track's centerline with cumulative arc length. `snap` puts a (lat, lon) on
    the line and returns its s in metres from the start line, 0..length."""

    def __init__(self, geometry: dict | None, start_line: dict | None = None,
                 max_match_m: float = MAX_MATCH_M) -> None:
        self.coords = polyline(geometry)
        self.max_match_m = max_match_m
        self._lengths = [0.0]
        for a, b in zip(self.coords, self.coords[1:]):
            self._lengths.append(self._lengths[-1] + _meters(a[0], a[1], b[0], b[1]))
        self.length_m = self._lengths[-1]
        self._start_offset = 0.0
        point = _start_point(start_line)  # [lon, lat]
        if self.length_m > 0 and len(point) >= 2:
            self._start_offset = self.snap_raw(point[1], point[0]) or 0.0

    def snap_raw(self, lat: float, lon: float) -> float | None:
        """s from the geometry's first point, with the distance check. None off-track."""
        if self.length_m <= 0:
            return None
        best: tuple[float, float] | None = None  # (distance, s)
        for i, (a, b) in enumerate(zip(self.coords, self.coords[1:])):
            distance, t = _project((lon, lat), a, b)
            s = self._lengths[i] + t * (self._lengths[i + 1] - self._lengths[i])
            if best is None or distance < best[0]:
                best = (distance, s)
        if best is None or best[0] > self.max_match_m:
            return None
        return best[1]

    def snap(self, lat: float, lon: float) -> float | None:
        """s from the start line, wrapped into [0, length)."""
        s = self.snap_raw(lat, lon)
        if s is None or self.length_m <= 0:
            return None
        return (s - self._start_offset) % self.length_m


def _start_point(start_line: dict | None) -> list:
    geo: Any = start_line or {}
    if geo.get("type") == "Feature":
        geo = geo.get("geometry") or {}
    if geo.get("type") == "Point":
        return geo.get("coordinates") or []
    return []


def fetch_lap_rows(database_url: str, source_session: str, device_id: str) -> list[dict[str, Any]]:
    """A session's vehicle_state rows for lap math: the timestamp, its fix and one
    speed (CAN, else GPS). psycopg2 here like analytics.fetch_session_rows."""
    import psycopg2
    from psycopg2.extras import RealDictCursor

    query = """
        SELECT t, lat, lon, speed_kph, gps_speed_kph
        FROM telemetry.vehicle_state
        WHERE source_session = %s AND device_id = %s
        ORDER BY t
    """
    with psycopg2.connect(database_url) as conn, conn.cursor(cursor_factory=RealDictCursor) as cur:
        cur.execute(query, (source_session, device_id))
        raw = cur.fetchall()
    return [
        {"t": r["t"], "lat": r["lat"], "lon": r["lon"],
         "kph": r["speed_kph"] if r["speed_kph"] is not None else r["gps_speed_kph"]}
        for r in raw if r["lat"] is not None and r["lon"] is not None
    ]


def session_laps(rows: list[dict[str, Any]], course: Course, track_id: int,
                 track_name: str, session: str = "", device: str = "") -> list[LapSeries]:
    """A session's vehicle_state rows (t, lat, lon, kph) as laps against the course:
    snapped to s (rows without a fix or off the course are skipped), then the s-wrap
    laps of analytics.build_lap_series."""
    snapped = [
        TrackPositionRow(
            captured_at=r["t"], device_id=device, source_session=session,
            track_id=track_id, track_name=track_name, track_length_m=course.length_m,
            s_m=s, ground_speed_kph=r.get("kph"),
        )
        for r in rows
        if r.get("lat") is not None and r.get("lon") is not None
        and (s := course.snap(r["lat"], r["lon"])) is not None
    ]
    return build_lap_series(snapped)


def lap_summaries(laps: list[LapSeries]) -> list[dict[str, Any]]:
    """Per lap, for the lap list: its times and speeds, and whether it is a full lap
    (a middle chunk of the session, at least MIN_LAP_S long, with no gap in it: the
    first and last chunks start and end wherever the session did, and a chunk that
    spans a departure from the course is not a lap)."""
    out = []
    for i, lap in enumerate(laps):
        speeds = [s.ground_speed_kph for s in lap.samples if s.ground_speed_kph is not None]
        gap_s = max(
            ((b.captured_at - a.captured_at).total_seconds() for a, b in zip(lap.samples, lap.samples[1:])),
            default=0.0,
        )
        out.append({
            "lap_number": lap.lap_number,
            "started_at": lap.started_at.isoformat(),
            "ended_at": lap.ended_at.isoformat(),
            "duration_s": round(lap.duration_s, 2),
            "mean_speed_kph": round(sum(speeds) / len(speeds), 2) if speeds else None,
            "max_speed_kph": round(max(speeds), 2) if speeds else None,
            "complete": 0 < i < len(laps) - 1 and MIN_LAP_S <= lap.duration_s and gap_s <= MAX_GAP_S,
        })
    return out


def delta_trace(laps: list[LapSeries], reference: LapSeries, comparison: LapSeries,
                step_m: float = 10.0) -> list[dict]:
    return build_delta_trace(reference, comparison, step_m)


def sector_stats(lap: LapSeries, divisions: int) -> list[dict]:
    """The lap in equal s-ranges: time in each, entry/exit/min/mean/max speed. The
    chunk's last row sits just short of the start/finish wrap, so the lap is closed at
    full track length for the final sector's end time."""
    edge = lap.track_length_m / divisions
    segments = [
        {"name": f"sector {i + 1}", "s_start_m": i * edge, "s_end_m": (i + 1) * edge}
        for i in range(divisions)
    ]
    if lap.samples and lap.samples[-1].s_m < lap.track_length_m:
        last = lap.samples[-1]
        lap = dataclasses.replace(lap, samples=lap.samples + (
            LapSample(captured_at=lap.ended_at, s_m=lap.track_length_m,
                                 elapsed_s=lap.duration_s, ground_speed_kph=last.ground_speed_kph),
        ))
    return build_segment_stats(lap, segments)
