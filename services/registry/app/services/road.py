"""How rough the road is under each vehicle_state row, rated 1-5, and the hardest hits.
Pure: rows in, one value per row out. Plan: docs/plans/2026-12-19-road-quality.md, step 1.

- Vertical axis, per drive: the median of the rows' `imu_up` (world up in the sensor frame,
  from the IMU's rotation vector) while moving. A drive without enough of them falls back to
  the yaw axis gforce.py fits; the caller passes it in. The drive median, not each row's own
  `imu_up`: the fusion tilts up to 9-13 deg under sustained g (p95, 2026-12-19).
- Per row: `vert_peak`, the row's hardest vertical jolt about its own mean (from
  `accel_peaks`, so steady braking and cornering drop out). `vertical()` also gives the
  RMS (from `accel_cov`), for comparison.
- Index: `vert_peak / (speed / REF_KPH) ** K`, the jolt as felt at 50 km/h, on rows at
  MIN_KPH or more with at least MIN_SAMPLES IMU samples. Slower rows are not rated. The peak,
  not the RMS: on the same 100 m of road, passes on different Impala drives agree better
  (Spearman 0.47 against 0.39 per row, 0.49 against 0.41 smoothed, 2026-12-19). Why, ⚠ a
  hypothesis: above 100 km/h the RMS jumps and the peak-to-RMS ratio falls from 2.4 to 2.1,
  as a steady shake (wheel imbalance?) would make it, which the road doesn't explain.
- `rough`: each rated row's median index over +-SMOOTH_M of distance along the drive, and
  `level` is 1 (Smooth) to 5 (Very rough) by BANDS.
- Hits: rows whose `vert_peak` is at least HIT_MIN_G and HIT_RATIO times the median
  `vert_peak` of the other moving rows within HIT_AROUND_M. With fewer than HIT_MIN_AROUND of
  them there is no road to compare with, and no hit. Speed bumps, rail crossings and expansion
  joints count: things the car hit. A hit felt in two neighbouring rows is kept once.
  `hit_position` places it in time between the GPS fixes either side.

Per-car scale: `scale` multiplies every vertical peak before anything else, so the index, the
levels and the hits are all on one baseline: the Impala with its dongle mounted as in December
2026 (scale 1.0), where K, BANDS and the hit thresholds were set. Another car, or the same car
after a mount or sensor change, gets the factor that brings its readings to that baseline. The
registry keeps it per vehicle, from a date (vehicle_road_scales).

This file is in services/registry/app/services/road.py (the route map) and
services/drive_summary/app/road.py (the summary), so the two agree. drive-summary's tests
fail if the copies differ.
"""

from __future__ import annotations

import bisect
import math
import statistics
from dataclasses import dataclass
from datetime import datetime
from typing import Any

G = 9.80665
REF_KPH = 50.0  # the index is the roughness as felt at this speed
K = 0.62  # vert_peak grows as speed ** K on the same stretch (Impala, 2026-12-19)
MIN_KPH = 30.0  # slower rows are stop-and-go, parking and slow speed bumps: not rated
MIN_SAMPLES = 40  # of the row's 50 IMU samples
UP_MIN_KPH = 10.0  # rows whose imu_up feeds the drive's vertical axis
MIN_UP_ROWS = 30  # moving rows with imu_up needed to use their median as the axis
SMOOTH_M = 50.0  # a row's rating is the median index within this distance either side
MAX_GAP_S = 5.0  # a hit is placed between two fixes only when they are this close
ROW_S = 1.0  # vehicle_state's interval
# index (m/s2) where levels 2, 3, 4 and 5 start. Version 1: the quintiles of the smoothed index
# over the Impala's 1,256 rated km (2026-12-19), before the anchor check with the user.
BANDS = (1.33, 1.73, 2.16, 2.70)
BANDS_VERSION = 1
LEVELS = ("Smooth", "Good", "Fair", "Rough", "Very rough")
HIT_MIN_KPH = 20.0
# Hits: 0.05 per km on Smooth stretches and 1.9 on Very rough ones (Impala, 2026-12-19)
HIT_MIN_G = 0.8  # a hit's vertical peak, g
HIT_RATIO = 2.0  # ... and this many times the median vert_peak around it
HIT_AROUND_M = 100.0  # ... within this distance either side (rows at HIT_MIN_KPH or more)
HIT_MIN_AROUND = 2  # rows around a hit needed to tell it from the road
HIT_SAME_S = 1.0  # peaks closer than this in time are one hit


@dataclass
class Hit:
    row: int  # index into the rows given
    ms: int  # the peak's offset from the row's t
    peak_g: float  # vertical, g, times the car's scale
    kph: float


@dataclass
class Road:
    axis: tuple[float, float, float] | None  # vertical, unit vector in the sensor frame; sign unknown
    source: str | None  # "quaternion", "yaw", or None: no axis, nothing rated
    dist_m: list[float]  # distance along the drive at each row, from its speed
    index: list[float | None]  # each rated row's own index
    rough: list[float | None]  # the smoothed index
    level: list[int | None]  # 1-5
    hits: list[Hit]
    scale: float = 1.0  # the per-car factor applied


def _seconds(t: Any) -> float:
    return t.timestamp() if isinstance(t, datetime) else float(t)


def _speed(r: dict[str, Any]) -> float | None:
    """CAN speed, GPS speed when the vehicle has no speed signal."""
    return r.get("speed_kph") if r.get("speed_kph") is not None else r.get("gps_speed_kph")


def _unit(v: tuple[float, float, float]) -> tuple[float, float, float] | None:
    n = math.sqrt(sum(c * c for c in v))
    return None if n < 1e-9 else (v[0] / n, v[1] / n, v[2] / n)


def vertical_axis(rows: list[dict[str, Any]], yaw_axis: tuple[float, float, float] | None = None
                  ) -> tuple[tuple[float, float, float] | None, str | None]:
    ups = [r["imu_up"] for r in rows if r.get("imu_up") and (_speed(r) or 0.0) >= UP_MIN_KPH]
    if len(ups) >= MIN_UP_ROWS:
        axis = _unit(tuple(statistics.median(float(u[a]) for u in ups) for a in "xyz"))
        if axis is not None:
            return axis, "quaternion"
    if yaw_axis is not None:
        return _unit(tuple(float(c) for c in yaw_axis)), "yaw"
    return None, None


def vertical(r: dict[str, Any], u: tuple[float, float, float]) -> tuple[float | None, float | None]:
    """The row's vertical RMS about its own mean and its hardest vertical hit, m/s2."""
    cov = r.get("accel_cov")
    if not cov:
        return None, None
    x, y, z = u
    var = (cov["xx"] * x * x + cov["yy"] * y * y + cov["zz"] * z * z
           + 2 * (cov["xy"] * x * y + cov["xz"] * x * z + cov["yz"] * y * z))
    peaks = r.get("accel_peaks") or []
    peak = max((abs(p["x"] * x + p["y"] * y + p["z"] * z) for p in peaks), default=None)
    return math.sqrt(max(var, 0.0)), peak


def level_of(rough: float | None) -> int | None:
    return None if rough is None else bisect.bisect_right(BANDS, rough) + 1


def _distance(rows: list[dict[str, Any]], ts: list[float]) -> list[float]:
    """Metres along the drive at each row, from the speeds either side of each step. Across a
    gap in the rows this is a guess, but a gap of more than a few seconds at a rated speed is
    already wider than the smoothing window."""
    dist, d = [], 0.0
    for i, r in enumerate(rows):
        if i:
            speeds = [x for x in (_speed(rows[i - 1]), _speed(r)) if x is not None]
            d += max(statistics.mean(speeds or [0.0]), 0.0) / 3.6 * max(ts[i] - ts[i - 1], 0.0)
        dist.append(d)
    return dist


def _window_median(values: list[float | None], dist: list[float], at: list[int],
                   half_m: float = SMOOTH_M, others_only: bool = False, min_n: int = 1) -> list[float | None]:
    """For each row in `at` (ascending), the median of the non-null values within half_m of it
    (leaving its own out with `others_only`), or None with fewer than min_n of them."""
    have = [i for i, v in enumerate(values) if v is not None]
    out: list[float | None] = [None] * len(values)
    lo = hi = 0
    for i in at:
        while lo < len(have) and dist[have[lo]] < dist[i] - half_m:
            lo += 1
        hi = max(hi, lo)
        while hi < len(have) and dist[have[hi]] <= dist[i] + half_m:
            hi += 1
        near = [values[j] for j in have[lo:hi] if not (others_only and j == i)]
        out[i] = statistics.median(near) if near and len(near) >= min_n else None
    return out


def road(rows: list[dict[str, Any]], yaw_axis: tuple[float, float, float] | None = None,
         scale: float = 1.0) -> Road:
    """`rows` in time order, with t, speed_kph, gps_speed_kph, imu_samples, imu_up, accel_cov and
    accel_peaks (and lat, lon and gps_fixes for hit_position). `yaw_axis` (gforce.g_forces) is the
    fallback when too few rows have imu_up. `scale`: the car's factor to the baseline."""
    n = len(rows)
    ts = [_seconds(r["t"]) for r in rows]
    dist = _distance(rows, ts)
    none: list[Any] = [None] * n
    axis, source = vertical_axis(rows, yaw_axis)
    if axis is None:
        return Road(None, None, dist, none, list(none), list(none), [], scale)

    vpeak = [None if p is None else p * scale for p in (vertical(r, axis)[1] for r in rows)]

    index: list[float | None] = [None] * n
    for i, r in enumerate(rows):
        kph = _speed(r)
        if vpeak[i] is not None and kph is not None and kph >= MIN_KPH and (r.get("imu_samples") or 0) >= MIN_SAMPLES:
            index[i] = vpeak[i] / (kph / REF_KPH) ** K
    rated = [i for i in range(n) if index[i] is not None]
    rough = _window_median(index, dist, rated)
    level = [level_of(x) for x in rough]

    # the road a hit is compared with: moving rows only, as distance stands still at a stop and
    # the idle rows there would all count as nearby
    moving = [v if v is not None and (_speed(r) or 0.0) >= HIT_MIN_KPH and (r.get("imu_samples") or 0) >= MIN_SAMPLES
              else None for v, r in zip(vpeak, rows)]
    candidates = [i for i in range(n) if moving[i] is not None and moving[i] >= HIT_MIN_G * G]
    around = _window_median(moving, dist, candidates, HIT_AROUND_M, others_only=True, min_n=HIT_MIN_AROUND)
    hits: list[Hit] = []
    for i in candidates:
        if around[i] is None or vpeak[i] < HIT_RATIO * around[i]:
            continue
        r = rows[i]
        peak = max(r["accel_peaks"], key=lambda p: abs(p["x"] * axis[0] + p["y"] * axis[1] + p["z"] * axis[2]))
        hit = Hit(i, int(peak["ms"]), vpeak[i] / G, float(_speed(r)))
        if hits:
            last = hits[-1]
            if (ts[i] + hit.ms / 1000) - (ts[last.row] + last.ms / 1000) < HIT_SAME_S:
                if hit.peak_g > last.peak_g:
                    hits[-1] = hit
                continue
        hits.append(hit)
    return Road(axis, source, dist, index, rough, level, hits, scale)


def _fix_time(r: dict[str, Any]) -> float:
    """When the row's GPS fix was taken, estimated. vehicle_state keeps the last fix in
    [t, t + 1 s) without its time. With n fixes evenly spread at an unknown phase, the last one
    falls at t + 1 - 0.5/n on average: mid-row with 1 Hz GPS, near the end with 10 Hz."""
    n = max(int(r.get("gps_fixes") or 1), 1)
    return _seconds(r["t"]) + ROW_S * (1 - 0.5 / n)


def hit_position(rows: list[dict[str, Any]], hit: Hit) -> tuple[float, float] | None:
    """The hit's lat/lon, interpolated in time between the fixes either side of it (the
    previous row's or the next row's, whichever brackets it), or its own row's fix when that
    other fix is missing or more than MAX_GAP_S away."""
    r = rows[hit.row]
    if r.get("lat") is None or r.get("lon") is None:
        return None
    at = _seconds(r["t"]) + hit.ms / 1000
    here = _fix_time(r)
    j = hit.row - 1 if at < here else hit.row + 1
    if 0 <= j < len(rows):
        o = rows[j]
        there = _fix_time(o)
        if o.get("lat") is not None and o.get("lon") is not None and 0 < abs(there - here) <= MAX_GAP_S:
            f = min(max((at - here) / (there - here), 0.0), 1.0)  # 0 at this row's fix, 1 at the other's
            return r["lat"] + f * (o["lat"] - r["lat"]), r["lon"] + f * (o["lon"] - r["lon"])
    return r["lat"], r["lon"]
