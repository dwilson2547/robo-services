"""Longitudinal and lateral g for each vehicle_state row, with no knowledge of how the
dongle is mounted. Pure: rows in, one value per row out.

- Longitudinal: the change in CAN speed across the row's two neighbours (central
  difference), only where the three rows are consecutive intervals. Positive = speeding up.
- Lateral: CAN speed x yaw rate. The yaw axis is the gyro axis the car turns about most
  (the principal axis of the rows' mean rotation rates), so any mount works. With GPS
  headings it is fitted on the seconds the heading is turning, so bumps on a straight
  can't pull it toward pitch or roll, and checked against them: the yaw rate must follow
  the heading rate, or the drive gets no lateral g at all. That match also sets the sign:
  positive means turning right (the car accelerates to the right, the people in it are
  pushed left). The phone's own GPS reports heading changes 1-3 s after the gyro sees them
  (the dongle's receiver does not), so the match tries the heading up to HEADING_LAGS_S
  late and keeps the best; the lateral values themselves use only the gyro and CAN speed,
  which are in step. Without enough turning headings to check against (no GPS, or a
  drive that hardly turns) the axis is fitted on every moving second, the sign is
  unknown and `lateral` holds magnitudes.

The IMU's own linear acceleration is not used: it fades to about zero within 2-3 s of
sustained braking or cornering. Measured 2026-12-11 on two drives, where this lateral
matched speed x GPS heading rate with slope 1.00
(docs/notes/bno085-linear-accel-fades-on-sustained-g-use-speed-x-signed-.md).

This file is in services/registry/app/services/gforce.py (the route map) and
services/drive_summary/app/gforce.py (the summary's peaks and events), so the two agree.
drive-summary's tests fail if the copies differ.
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from datetime import datetime
from typing import Any

G = 9.80665
LATERAL_MIN_KPH = 10.0  # below this the turning is parking; speed x yaw rate is tiny anyway
SIGN_MIN_KPH = 20.0  # GPS heading is trusted only while moving at least this fast
TURNING_DEG_S = 3.0  # a heading changing at least this fast is a turn (fits the axis)
MIN_SIGN_PAIRS = 10  # turning heading changes needed to fit, check and sign the axis
MIN_SIGN_CORR = 0.5  # |correlation| of yaw rate with heading rate needed (0.97-1.0 on dongle GPS, 0.5-0.73 phone GPS)
HEADING_LAGS_S = (0, 1, 2, 3)  # how late the GPS heading may be, in rows (phone GPS best at 1-3)
MAX_HEADING_G = 1.5  # a heading change needing more sideways g than this is a bad fix (e.g. no bearing, sent as 0)
AXES = ("x", "y", "z")


@dataclass
class GForces:
    longitudinal: list[float | None]
    lateral: list[float | None]
    signed: bool  # lateral is + right / - left; False: magnitudes, the sign unknown
    yaw_axis: tuple[float, float, float] | None  # unit vector in the sensor frame, + = right turn when signed


def _seconds(t: Any) -> float:
    return t.timestamp() if isinstance(t, datetime) else float(t)


def _vector(gyro: Any) -> tuple[float, float, float] | None:
    if not gyro:
        return None
    try:
        return tuple(float(gyro[a]) for a in AXES)  # type: ignore[return-value]
    except (KeyError, TypeError, ValueError):
        return None


def principal_axis(vectors: list[tuple[float, float, float]]) -> tuple[float, float, float] | None:
    """The unit axis carrying most of the vectors' energy (top eigenvector of sum v v^T), by
    power iteration; its sign is arbitrary. None when every vector is zero."""
    m = [[sum(v[i] * v[j] for v in vectors) for j in range(3)] for i in range(3)]
    if max(m[i][i] for i in range(3)) <= 0:
        return None
    k = max(range(3), key=lambda i: m[i][i])
    x = [1.0 if i == k else 0.0 for i in range(3)]
    for _ in range(100):
        y = [sum(m[i][j] * x[j] for j in range(3)) for i in range(3)]
        norm = math.sqrt(sum(c * c for c in y))
        if norm == 0:
            return None
        y = [c / norm for c in y]
        done = sum(abs(a - b) for a, b in zip(x, y)) < 1e-12
        x = y
        if done:
            break
    return (x[0], x[1], x[2])


def _correlation(a: list[float], b: list[float]) -> float | None:
    n = len(a)
    ma, mb = sum(a) / n, sum(b) / n
    sab = sum((x - ma) * (y - mb) for x, y in zip(a, b))
    saa = sum((x - ma) ** 2 for x in a)
    sbb = sum((y - mb) ** 2 for y in b)
    if saa <= 0 or sbb <= 0:
        return None
    return sab / math.sqrt(saa * sbb)


def g_forces(rows: list[dict[str, Any]]) -> GForces:
    """g for each row, in the rows' order. Rows must be sorted by `t` (datetime or epoch
    seconds) and carry `speed_kph` (CAN), `gyro_mean` ({x, y, z} deg/s), `heading_deg` and
    `gps_speed_kph`; a missing value gives None for that row, not an error."""
    n = len(rows)
    ts = [_seconds(r["t"]) for r in rows]
    gaps = sorted(b - a for a, b in zip(ts, ts[1:]) if b > a)
    interval = gaps[len(gaps) // 2] if gaps else 1.0  # median: one odd short gap must not redefine "consecutive"
    speed = [r.get("speed_kph") for r in rows]
    gyro = [_vector(r.get("gyro_mean")) for r in rows]

    longitudinal: list[float | None] = [None] * n
    for i in range(1, n - 1):
        if speed[i - 1] is None or speed[i + 1] is None:
            continue
        if abs(ts[i + 1] - ts[i - 1] - 2 * interval) > interval / 2:
            continue
        longitudinal[i] = (speed[i + 1] - speed[i - 1]) / 3.6 / (2 * interval) / G

    turning = [i for i in range(n) if gyro[i] is not None and speed[i] is not None and speed[i] >= LATERAL_MIN_KPH]

    # heading changes between consecutive rows while moving: (row, deg/s)
    pairs: list[tuple[int, float]] = []
    for i in range(1, n):
        h0, h1 = rows[i - 1].get("heading_deg"), rows[i].get("heading_deg")
        moving = rows[i].get("gps_speed_kph")
        moving = speed[i] if moving is None else moving
        if h0 is None or h1 is None or gyro[i] is None or moving is None or moving < SIGN_MIN_KPH:
            continue
        dt = ts[i] - ts[i - 1]
        if abs(dt - interval) > interval / 2:
            continue
        rate = ((h1 - h0 + 180.0) % 360.0 - 180.0) / dt
        if moving / 3.6 * math.radians(abs(rate)) / G > MAX_HEADING_G:
            continue
        pairs.append((i, rate))
    turns = [i for i, rate in pairs if abs(rate) >= TURNING_DEG_S]

    def fit(rows_: list[int]) -> tuple[float, float, float] | None:
        return principal_axis([gyro[i] for i in rows_ if gyro[i] is not None])  # type: ignore[misc]

    def yaw_about(axis_: tuple[float, float, float], i: int) -> float:  # deg/s about the axis
        g = gyro[i]
        return g[0] * axis_[0] + g[1] * axis_[1] + g[2] * axis_[2]  # type: ignore[index]

    signed = False
    if len(turns) >= MIN_SIGN_PAIRS:
        # the heading change in row i is matched with the gyro `lag` rows earlier
        best: tuple[float, tuple[float, float, float]] | None = None
        for lag in HEADING_LAGS_S:
            def back(i: int) -> int | None:  # the row `lag` intervals before row i, if there is one
                j = i - lag
                ok = j >= 0 and abs(ts[i] - ts[j] - lag * interval) <= interval / 2 and gyro[j] is not None
                return j if ok else None
            lagged = [(back(i), rate) for i, rate in pairs if back(i) is not None]
            axis_ = fit([j for j in map(back, turns) if j is not None])
            if axis_ is None or len(lagged) < MIN_SIGN_PAIRS:
                continue
            corr = _correlation([yaw_about(axis_, j) for j, _ in lagged], [rate for _, rate in lagged])
            if corr is not None and (best is None or abs(corr) > abs(best[0])):
                best = (corr, axis_)
        if best is None or abs(best[0]) < MIN_SIGN_CORR:
            # the gyro doesn't follow the car's turning: no axis to trust
            return GForces(longitudinal, [None] * n, False, None)
        corr, axis = best
        signed = True
        if corr < 0:
            axis = (-axis[0], -axis[1], -axis[2])
    else:
        axis = fit(turning)  # type: ignore[assignment]
        if axis is None:
            return GForces(longitudinal, [None] * n, False, None)

    def yaw_rate(i: int) -> float:
        return yaw_about(axis, i)  # type: ignore[arg-type]

    lateral: list[float | None] = [None] * n
    for i in turning:
        g = speed[i] / 3.6 * math.radians(yaw_rate(i)) / G  # type: ignore[operator]
        lateral[i] = g if signed else abs(g)
    return GForces(longitudinal, lateral, signed, axis)
