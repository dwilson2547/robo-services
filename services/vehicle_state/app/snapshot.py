"""One frame's samples -> vehicle state rows, one per interval
(docs/plans/2026-11-03-trip-pipelines.md §3).

Pure: no I/O. `Carry` is the session's signal state across frames; build_rows
updates it, so frames of a session must be built in time order.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any

from .roles import apply_roles

AXES = ("x", "y", "z")


@dataclass
class CanSample:
    t_us: int
    signals: dict[str, float]


@dataclass
class GpsFix:
    t_us: int
    payload: dict[str, Any]


@dataclass
class ImuSample:
    t_us: int
    accel: dict[str, float]  # linear acceleration (gravity removed), m/s², sensor frame
    gyro: dict[str, float]
    # the game rotation vector {w, x, y, z}; kreceiver sends it on every 5th sample (10 Hz)
    quat: dict[str, float] | None = None


@dataclass
class FrameData:
    source_session: str
    device_id: str
    base_us: int
    can: list[CanSample] = field(default_factory=list)
    gps: list[GpsFix] = field(default_factory=list)
    imu: list[ImuSample] = field(default_factory=list)
    imu_filled: int | None = None  # from the frame receipt
    dbc: str | None = None


# signal -> (value, time it was last seen, us)
Carry = dict[str, tuple[float, int]]


def _axis_stats(samples: list[dict[str, float]]) -> tuple[dict, dict, dict] | tuple[None, None, None]:
    if not samples:
        return None, None, None
    mean = {a: sum(s[a] for s in samples) / len(samples) for a in AXES}
    low = {a: min(s[a] for s in samples) for a in AXES}
    high = {a: max(s[a] for s in samples) for a in AXES}
    return mean, low, high


COV_PAIRS = {"xx": (0, 0), "yy": (1, 1), "zz": (2, 2), "xy": (0, 1), "xz": (0, 2), "yz": (1, 2)}


def _accel_spread(samples: list[ImuSample], start_us: int,
                  up: dict[str, float] | None) -> tuple[dict | None, list[dict] | None]:
    """How the acceleration varied within the interval, for road roughness
    (docs/plans/2026-12-19-road-quality.md).

    - cov: covariance about the interval's own mean, (m/s²)². Sustained braking or
      cornering is the mean and drops out; what's left is the shaking. For any unit axis
      u the variance along it is uᵀ·cov·u, so the vertical can be chosen later, per drive.
    - peaks: candidate hardest hits, each a sample's deviation from that mean with its
      offset in ms from the interval start: the sample farthest from the mean, the one
      farthest along each sensor axis, and the one farthest along `up` when there is one
      (distinct samples, in that order). max |u·peak| over them is exact for u along a
      sensor axis or `up`, and a lower bound between them; a single norm peak would lose a
      vertical hit to a bigger sideways jolt in the same second.

    None for both with fewer than two samples."""
    n = len(samples)
    if n < 2:
        return None, None
    mean = [sum(s.accel[a] for s in samples) / n for a in AXES]
    dev = [[s.accel[a] - m for a, m in zip(AXES, mean)] for s in samples]
    cov = {k: sum(d[i] * d[j] for d in dev) / n for k, (i, j) in COV_PAIRS.items()}
    directions: list[tuple[float, float, float] | None] = [None, (1.0, 0.0, 0.0), (0.0, 1.0, 0.0), (0.0, 0.0, 1.0)]
    if up is not None:
        directions.append((up["x"], up["y"], up["z"]))
    picked: list[int] = []
    for u in directions:
        if u is None:  # the vector norm
            k = max(range(n), key=lambda i: sum(c * c for c in dev[i]))
        else:
            k = max(range(n), key=lambda i: abs(dev[i][0] * u[0] + dev[i][1] * u[1] + dev[i][2] * u[2]))
        if k not in picked:  # max() keeps the first on a tie
            picked.append(k)
    peaks = [{"x": dev[k][0], "y": dev[k][1], "z": dev[k][2], "ms": (samples[k].t_us - start_us) // 1000}
             for k in picked]
    return cov, peaks


def _up(samples: list[ImuSample]) -> dict[str, float] | None:
    """World up in the sensor frame, averaged over the interval's quaternions: the third
    row of the sensor-to-world rotation (game rotation vector, world Z up;
    docs/hardware/bno085_9dof_imu.md). None when the interval has no quaternion."""
    ux = uy = uz = 0.0
    found = False
    for s in samples:
        q = s.quat
        if not q:
            continue
        try:
            w, x, y, z = (float(q[c]) for c in ("w", "x", "y", "z"))
        except (KeyError, TypeError, ValueError):
            continue
        norm = math.sqrt(w * w + x * x + y * y + z * z)
        if norm == 0:
            continue
        w, x, y, z = w / norm, x / norm, y / norm, z / norm  # int16 components are not exactly unit length
        ux += 2 * (x * z - w * y)
        uy += 2 * (y * z + w * x)
        uz += 1 - 2 * (x * x + y * y)
        found = True
    length = math.sqrt(ux * ux + uy * uy + uz * uz)
    if not found or length < 1e-9:
        return None
    return {"x": ux / length, "y": uy / length, "z": uz / length}


def _iso(t_us: int) -> datetime:
    return datetime.fromtimestamp(t_us / 1_000_000, tz=UTC)


def build_rows(
    frame: FrameData, interval_us: int, carry: Carry, roles: dict[str, dict], complete: bool, frame_us: int = 1_000_000
) -> list[dict[str, Any]]:
    """Rows for every interval of the frame. Updates `carry` in place."""
    can = sorted(frame.can, key=lambda s: s.t_us)
    gps = sorted(frame.gps, key=lambda s: s.t_us)
    imu = sorted(frame.imu, key=lambda s: s.t_us)
    rows = []
    ci = gi = ii = 0
    for start in range(frame.base_us, frame.base_us + frame_us, interval_us):
        end = start + interval_us
        stats: dict[str, list[float]] = {}  # name -> [min, max, sum, count]
        while ci < len(can) and can[ci].t_us < end:
            sample = can[ci]
            for name, value in sample.signals.items():
                if value is None:
                    continue
                v = float(value)
                carry[name] = (v, sample.t_us)
                s = stats.get(name)
                if s is None:
                    stats[name] = [v, v, v, 1]
                else:
                    s[0], s[1], s[2], s[3] = min(s[0], v), max(s[1], v), s[2] + v, s[3] + 1
            ci += 1
        fixes = []
        while gi < len(gps) and gps[gi].t_us < end:
            fixes.append(gps[gi])
            gi += 1
        samples = []
        while ii < len(imu) and imu[ii].t_us < end:
            samples.append(imu[ii])
            ii += 1

        signals = {name: value for name, (value, _) in carry.items()}
        carried = {name: (end - seen) // 1000 for name, (_, seen) in carry.items() if seen < start}
        last_fix = fixes[-1].payload if fixes else {}
        accel_mean, accel_min, accel_max = _axis_stats([s.accel for s in samples])
        gyro_mean, gyro_min, gyro_max = _axis_stats([s.gyro for s in samples])
        imu_up = _up(samples)
        accel_cov, accel_peaks = _accel_spread(samples, start, imu_up)
        rows.append({
            "t": _iso(start),
            "source_session": frame.source_session,
            "device_id": frame.device_id,
            "frame_base_us": frame.base_us,
            **apply_roles(roles, signals),
            "lat": last_fix.get("latitude"),
            "lon": last_fix.get("longitude"),
            "alt_m": last_fix.get("altitude_m"),
            "gps_speed_kph": last_fix.get("ground_speed_kph"),
            "heading_deg": last_fix.get("heading_deg"),
            "num_sats": last_fix.get("num_sats"),
            "hdop": last_fix.get("hdop"),
            "gps_fixes": len(fixes),
            "accel_mean": accel_mean, "accel_min": accel_min, "accel_max": accel_max,
            "gyro_mean": gyro_mean, "gyro_min": gyro_min, "gyro_max": gyro_max,
            "accel_cov": accel_cov, "accel_peaks": accel_peaks, "imu_up": imu_up,
            "imu_samples": len(samples),
            "imu_filled_in_frame": frame.imu_filled,
            "signals": signals,
            "signal_stats": {n: [s[0], s[1], s[2] / s[3], s[3]] for n, s in stats.items()},
            "carried": carried,
            "dbc": frame.dbc,
            "complete": complete,
        })
    return rows
