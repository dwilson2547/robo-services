"""A drive's summary from its vehicle_state rows (docs/plans/2026-11-03-trip-pipelines.md §4,
adjusted by "Drive 1 findings"). Pure: rows in, metrics dict out.

- Distance: GPS (haversine, gaps over 5 s skipped, and only while moving, so parked
  GPS drift adds nothing) is the headline; CAN (speed x time) and the odometer are
  reported beside it.
- Longitudinal acceleration from the CAN speed (central difference); lateral as
  speed x signed yaw rate (gforce.py, shared with the registry's route map). The IMU's
  linear acceleration is not used: it fades to about zero within 2-3 s of sustained g.
- An event is a run of consecutive intervals beyond its threshold, counted once.
- Corners and hard-braking runs are emitted with their location, speeds and peak g, not
  just counted (plan docs/plans/2026-12-12-corner-and-lap-metrics.md). The corner guards
  were calibrated on the 48 drives in vehicle_state at the time: 0.15 g with a 2 s floor
  and 5 deg of heading change gives 6 corners per drive at the median, each 4 s and
  43 deg of turn; without the guards the same threshold finds up to 300 runs of noise
  (single bumps, parking twirls) on one drive.
- Wheel slip (version 7), when the vehicle's DBC maps the wheel-speed roles: front
  wheels against rear (the axle-pair differential: wheelspin / lockup) and the wheels
  against GPS ground speed. Honest limit: rows are 1 s, wheel speeds 20.5 Hz native, so
  sub-second lockup shows up damped; event detection, not measurement.
- Road roughness (version 9, road.py, plan docs/plans/2026-12-19-road-quality.md): rated
  distance per level 1-5, the roughest 500 m and the hits, on the baseline scale through the
  vehicle's road scale (the caller passes it in).
"""

from __future__ import annotations

import math
import statistics
from datetime import datetime
from typing import Any

from . import road as road_quality
from .gforce import g_forces

VERSION = 9  # 2: GPS distance only while moving (parked GPS drift added ~50 m in 40 s); 3: processing;
#             4: lateral about the drive's yaw axis, signed: peaks_g lateral_left / lateral_right;
#             5: the axis check allows a phone GPS heading 1-3 s late (4 dropped lateral on 9 such drives);
#             6: corners and hard-braking runs with locations and speeds; the yaw fit kept in quality;
#             7: wheel slip (front-minus-rear, and wheels against GPS) when the vehicle has wheel roles;
#             8: the summary's row query carries the wheel speeds (7's were computed without them);
#             9: road roughness (road.py), on the vehicle's road scale
FRAME_S = 1.0  # the phone's frames are 1 s long
MOVING_KPH = 1.0
GPS_GAP_S = 5.0
GPS_MOVING_KPH = 3.0
THRESHOLDS_G = {"hard_braking": -0.35, "hard_acceleration": 0.30, "sharp_cornering": 0.40}
CORNER_LAT_G = 0.15  # below the event threshold: corner detection wants every real corner, street or track
CORNER_MIN_S = 2.0  # a one-interval run is a bump or a glitch, not a corner
CORNER_MIN_HEADING_DEG = 5.0  # the GPS heading must agree the car turned (None without GPS: not checked)
HIGH_RPM = 4000.0
WHEELS = ("wheel_fl_kph", "wheel_fr_kph", "wheel_rl_kph", "wheel_rr_kph")
ROUGHEST_M = 500.0  # the roughest stretch reported: at least this long ...
ROUGHEST_MAX_M = 750.0  # ... and no longer, so it doesn't bridge a gap in the rows
ROLE_COLUMNS = ("speed_kph", "rpm", "throttle_pct", "brake_on", "brake_kpa", "gear", "steering_deg",
                "odometer_km", "coolant_c", "oil_temp_c", "prndl", *WHEELS)


def _r(x: float | None, n: int = 3) -> float | None:
    return None if x is None else round(x, n)


def haversine_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp, dl = p2 - p1, math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * 6371.0088 * math.asin(math.sqrt(a))


def _runs(flags: list[bool]) -> int:
    return sum(1 for i, f in enumerate(flags) if f and (i == 0 or not flags[i - 1]))


def _runs_of(flags: list[bool]) -> list[tuple[int, int]]:
    """(first, last) row index of each run of consecutive True flags."""
    out, start = [], None
    for i, f in enumerate(flags):
        if f and start is None:
            start = i
        elif not f and start is not None:
            out.append((start, i - 1))
            start = None
    if start is not None:
        out.append((start, len(flags) - 1))
    return out


def _heading_change(rows: list[dict[str, Any]], i0: int, i1: int) -> float | None:
    """Net heading change over rows i0..i1, deg, + = clockwise. None when no row has a heading."""
    total, prev = 0.0, None
    for i in range(i0, i1 + 1):
        h = rows[i].get("heading_deg")
        if h is None:
            continue
        if prev is not None:
            total += (h - prev + 180.0) % 360.0 - 180.0
        prev = h
    return total if prev is not None else None


def _speed(r: dict[str, Any]) -> float | None:
    """CAN speed, GPS speed when the vehicle has no speed signal."""
    return r.get("speed_kph") if r.get("speed_kph") is not None else r.get("gps_speed_kph")


def _corners(rows: list[dict[str, Any]], lat: list[float | None], interval: float,
             signed: bool) -> list[dict[str, Any]]:
    corners = []
    for i0, i1 in _runs_of([g is not None and abs(g) >= CORNER_LAT_G for g in lat]):
        duration = (rows[i1]["t"] - rows[i0]["t"]).total_seconds() + interval
        heading = _heading_change(rows, i0, i1)
        if duration < CORNER_MIN_S or (heading is not None and abs(heading) < CORNER_MIN_HEADING_DEG):
            continue
        run = lat[i0:i1 + 1]
        peak = max(run, key=lambda g: abs(g))  # type: ignore[arg-type]
        speeds = [s for s in map(_speed, rows[i0:i1 + 1]) if s is not None]
        mid = rows[(i0 + i1) // 2]
        corners.append({
            "start": rows[i0]["t"].isoformat(),
            "end": rows[i1]["t"].isoformat(),
            "direction": ("right" if peak > 0 else "left") if signed else None,
            "entry_speed_kph": _r(_speed(rows[i0]), 1),
            "exit_speed_kph": _r(_speed(rows[i1]), 1),
            "apex_speed_kph": _r(min(speeds), 1) if speeds else None,
            "peak_lat_g": _r(abs(peak)),  # magnitude; direction carries the sign
            "heading_change_deg": _r(heading, 1),
            "lat": _r(mid.get("lat"), 6),
            "lon": _r(mid.get("lon"), 6),
            "duration_s": _r(duration, 1),
        })
    return corners


def _braking_events(rows: list[dict[str, Any]], lon: list[float | None],
                    interval: float) -> list[dict[str, Any]]:
    events = []
    for i0, i1 in _runs_of([g is not None and g <= THRESHOLDS_G["hard_braking"] for g in lon]):
        duration = (rows[i1]["t"] - rows[i0]["t"]).total_seconds() + interval
        mid = rows[(i0 + i1) // 2]
        diffs = [d for d in map(_front_minus_rear, rows[i0:i1 + 1]) if d is not None]
        events.append({
            "start": rows[i0]["t"].isoformat(),
            "end": rows[i1]["t"].isoformat(),
            "entry_speed_kph": _r(_speed(rows[i0]), 1),
            "exit_speed_kph": _r(_speed(rows[i1]), 1),
            "peak_lon_g": _r(min(lon[i0:i1 + 1])),  # type: ignore[type-arg,arg-type]
            "max_front_minus_rear_kph": _r(max(diffs, key=lambda d: abs(d))) if diffs else None,
            "lat": _r(mid.get("lat"), 6),
            "lon": _r(mid.get("lon"), 6),
            "duration_s": _r(duration, 1),
        })
    return events


def _front_minus_rear(r: dict[str, Any]) -> float | None:
    """Mean front wheels minus mean rear, kph: + the fronts are turning faster (wheelspin on a
    FWD car under power), - they are slower (a locking front). Across the axle pair, so the
    speedometer's over-read cancels. None without both wheel pairs."""
    front = [r[c] for c in WHEELS[:2] if r.get(c) is not None]
    rear = [r[c] for c in WHEELS[2:] if r.get(c) is not None]
    if not front or not rear:
        return None
    return sum(front) / len(front) - sum(rear) / len(rear)


def _wheel_slip(rows: list[dict[str, Any]]) -> dict[str, Any] | None:
    """The drive's wheel-slip reference, or None when no row carries wheel speeds.

    - front minus rear, the differential across the axle pair (wheelspin / lockup);
    - the wheels against GPS ground speed while moving (the speedometer over-read, and slip
      when all four wheels go together).
    Each is the moment of largest magnitude, with when it was.
    """
    diff_best: tuple[float, Any] | None = None
    gps_best: tuple[float, Any] | None = None
    for r in rows:
        diff = _front_minus_rear(r)
        if diff is not None and (diff_best is None or abs(diff) > abs(diff_best[0])):
            diff_best = (diff, r["t"])
        wheels = [r.get(c) for c in WHEELS if r.get(c) is not None]
        gps = r.get("gps_speed_kph")
        if wheels and gps is not None and gps >= GPS_MOVING_KPH:
            gap = sum(wheels) / len(wheels) - gps
            if gps_best is None or abs(gap) > abs(gps_best[0]):
                gps_best = (gap, r["t"])
    if diff_best is None and gps_best is None:
        return None
    return {
        "max_front_minus_rear_kph": _r(diff_best[0]) if diff_best else None,
        "front_minus_rear_at": diff_best[1].isoformat() if diff_best else None,
        "max_wheel_minus_gps_kph": _r(gps_best[0]) if gps_best else None,
        "wheel_minus_gps_at": gps_best[1].isoformat() if gps_best else None,
    }


def _span(values: list[float]) -> dict[str, float | None] | None:
    vals = [v for v in values if v is not None]
    if not vals:
        return None
    return {"start": _r(vals[0], 1), "max": _r(max(vals), 1), "end": _r(vals[-1], 1)}


def _roughest(rows: list[dict[str, Any]], rd: road_quality.Road, ts: list[float]) -> dict[str, Any] | None:
    """The stretch of rated rows, ROUGHEST_M to ROUGHEST_MAX_M long, with the highest mean
    smoothed index; its location is the rated row with a fix nearest its middle."""
    rated = [i for i, x in enumerate(rd.rough) if x is not None]
    prefix = [0.0]
    for i in rated:
        prefix.append(prefix[-1] + rd.rough[i])
    best, b = None, 0
    for a in range(len(rated)):
        b = max(b, a)
        while b < len(rated) and rd.dist_m[rated[b]] - rd.dist_m[rated[a]] < ROUGHEST_M:
            b += 1
        if b == len(rated):
            break
        if rd.dist_m[rated[b]] - rd.dist_m[rated[a]] <= ROUGHEST_MAX_M:
            mean = (prefix[b + 1] - prefix[a]) / (b + 1 - a)
            if best is None or mean > best[0]:
                best = (mean, a, b)
    if best is None:
        return None
    mean, a, b = best
    mid = (rd.dist_m[rated[a]] + rd.dist_m[rated[b]]) / 2
    fixed = [i for i in rated[a:b + 1] if rows[i].get("lat") is not None and rows[i].get("lon") is not None]
    at = min(fixed, key=lambda i: abs(rd.dist_m[i] - mid)) if fixed else None
    return {
        "start_s": _r(ts[rated[a]] - ts[0], 1), "end_s": _r(ts[rated[b]] - ts[0], 1),
        "length_m": _r(rd.dist_m[rated[b]] - rd.dist_m[rated[a]], 0),
        "lat": _r(rows[at]["lat"], 6) if at is not None else None,
        "lon": _r(rows[at]["lon"], 6) if at is not None else None,
        "mean_rough": _r(mean, 2), "level": road_quality.level_of(mean),
    }


def _road(rows: list[dict[str, Any]], ts: list[float], interval: float,
          yaw_axis: tuple[float, float, float] | None, scale: float) -> dict[str, Any]:
    rd = road_quality.road(rows, yaw_axis, scale)
    km = {str(lv): 0.0 for lv in range(1, 6)}
    for r, lv in zip(rows, rd.level):
        if lv is not None:
            km[str(lv)] += max(_speed(r) or 0.0, 0.0) * interval / 3600
    rough = [x for x in rd.rough if x is not None]
    hits = []
    for h in rd.hits:
        pos = road_quality.hit_position(rows, h)
        hits.append({"s": _r(ts[h.row] - ts[0] + h.ms / 1000, 1),
                     "lat": _r(pos[0], 6) if pos else None, "lon": _r(pos[1], 6) if pos else None,
                     "peak_g": _r(h.peak_g, 2), "kph": _r(h.kph, 1)})
    return {
        "axis": rd.source,  # "quaternion", "yaw", or null: no vertical axis, nothing rated
        "scale": scale,
        "k": road_quality.K,
        "bands": list(road_quality.BANDS),
        "bands_version": road_quality.BANDS_VERSION,
        "rated_km": _r(sum(km.values())),
        "km_by_level": {k: _r(v) for k, v in km.items()},
        "median_rough": _r(statistics.median(rough), 2) if rough else None,
        "roughest_500m": _roughest(rows, rd, ts),
        "hits": hits,
    }


def summarise(rows: list[dict[str, Any]], *, frames_received: int | None = None,
              completeness_pct: float | None = None, road_scale: float = 1.0) -> dict[str, Any]:
    rows = sorted(rows, key=lambda r: r["t"])
    if not rows:
        return {"version": VERSION, "empty": True}
    ts = [r["t"].timestamp() for r in rows]
    gaps = [b - a for a, b in zip(ts, ts[1:])]
    interval = min(gaps) if gaps else 1.0
    n = len(rows)
    speed = [r.get("speed_kph") for r in rows]
    rpm = [r.get("rpm") for r in rows]
    moving = [s is not None and s > MOVING_KPH for s in speed]

    # distances
    gps_km, last = 0.0, None
    for r, t, s, m in zip(rows, ts, speed, moving):
        if r.get("lat") is None or r.get("lon") is None:
            continue
        # moving by CAN speed; without CAN speed, by GPS speed
        going = m if s is not None else (r.get("gps_speed_kph") or 0) > GPS_MOVING_KPH
        if last is not None and t - last[0] <= GPS_GAP_S and going:
            gps_km += haversine_km(last[1], last[2], r["lat"], r["lon"])
        last = (t, r["lat"], r["lon"])
    can_km = sum(s * interval / 3600 for s in speed if s is not None)
    odo = [r.get("odometer_km") for r in rows if r.get("odometer_km") is not None]

    # longitudinal from CAN speed; lateral = speed x yaw rate (+ right, - left when signed)
    gf = g_forces(rows)
    lon_g, lat_g = gf.longitudinal, gf.lateral

    # selector and gears
    selector: dict[str, float] = {}
    gears: dict[str, float] = {}
    shifts = 0
    has_prndl = any(r.get("prndl") is not None for r in rows)
    prev_gear = None
    for r in rows:
        pos = r.get("prndl")
        if pos is not None:
            selector[pos] = selector.get(pos, 0) + interval
        gear = r.get("gear")
        in_drive = pos == "D" if has_prndl else gear is not None
        if in_drive and gear is not None:
            key = str(int(gear))
            gears[key] = gears.get(key, 0) + interval
            if prev_gear is not None and gear != prev_gear:
                shifts += 1
            prev_gear = gear
        elif has_prndl and pos != "D":
            prev_gear = None

    brake = [bool(r.get("brake_on")) for r in rows]
    brake_kpa = [r["brake_kpa"] for r in rows if r.get("brake_kpa") is not None]
    moving_speeds = [s for s, m in zip(speed, moving) if m]
    moving_rpm = [p for p, m in zip(rpm, moving) if m and p is not None]
    lon_vals = [g for g in lon_g if g is not None]
    lat_vals = [g for g in lat_g if g is not None]
    lat_abs = [abs(g) for g in lat_vals]
    gps_speeds = [r["gps_speed_kph"] for r in rows if r.get("gps_speed_kph") is not None]
    frames_used = len({r["frame_base_us"] for r in rows})

    return {
        "version": VERSION,
        "interval_s": interval,
        "started_at": rows[0]["t"].isoformat(),
        "duration_s": _r(ts[-1] - ts[0] + interval, 1),
        "moving_s": _r(sum(moving) * interval, 1),
        "idle_s": _r(sum(1 for s, p, m in zip(speed, rpm, moving) if not m and p) * interval, 1),
        "stops": sum(1 for i in range(1, n) if moving[i - 1] and not moving[i]),
        "distance_km": {
            "gps": _r(gps_km),
            "can": _r(can_km) if any(s is not None for s in speed) else None,
            "odometer": _r(max(odo) - min(odo)) if odo else None,
        },
        "speed_kph": {
            "avg_moving": _r(sum(moving_speeds) / len(moving_speeds), 1) if moving_speeds else None,
            "max_can": _r(max((s for s in speed if s is not None), default=None), 1),
            "max_gps": _r(max(gps_speeds, default=None), 1),
        },
        "engine": {
            "max_rpm": _r(max((p for p in rpm if p is not None), default=None), 0),
            "avg_rpm_moving": _r(sum(moving_rpm) / len(moving_rpm), 0) if moving_rpm else None,
            "seconds_above_4000": _r(sum(1 for p in rpm if p is not None and p > HIGH_RPM) * interval, 1),
        },
        "selector_s": {k: _r(v, 1) for k, v in sorted(selector.items())},
        "gears_s": {k: _r(v, 1) for k, v in sorted(gears.items(), key=lambda kv: int(kv[0]))},
        "shifts": shifts,
        "brakes": {
            "applications": sum(1 for i, b in enumerate(brake) if b and (i == 0 or not brake[i - 1])),
            "seconds": _r(sum(brake) * interval, 1),
            "max_kpa": _r(max(brake_kpa, default=None), 0),
        },
        "events": {
            "hard_braking": _runs([g is not None and g <= THRESHOLDS_G["hard_braking"] for g in lon_g]),
            "hard_acceleration": _runs([g is not None and g >= THRESHOLDS_G["hard_acceleration"] for g in lon_g]),
            "sharp_cornering": _runs([g is not None and abs(g) >= THRESHOLDS_G["sharp_cornering"] for g in lat_g]),
            "thresholds_g": THRESHOLDS_G,
        },
        "corners": _corners(rows, lat_g, interval, gf.signed),
        "braking_events": _braking_events(rows, lon_g, interval),
        "wheel_slip": _wheel_slip(rows),
        "road": _road(rows, ts, interval, gf.yaw_axis, road_scale),
        "peaks_g": {
            "braking": _r(min(lon_vals, default=None)),
            "acceleration": _r(max(lon_vals, default=None)),
            "lateral": _r(max(lat_abs, default=None)),
            # null when the drive's GPS headings can't tell left from right
            "lateral_right": _r(max(0.0, max(lat_vals))) if gf.signed and lat_vals else None,
            "lateral_left": _r(max(0.0, -min(lat_vals))) if gf.signed and lat_vals else None,
        },
        "temperatures_c": {
            "coolant": _span([r.get("coolant_c") for r in rows]),
            "oil": _span([r.get("oil_temp_c") for r in rows]),
        },
        "quality": {
            "completeness_pct": completeness_pct,
            "frames_used": frames_used,
            "frames_received": frames_received,
            "incomplete_frames": len({r["frame_base_us"] for r in rows if not r.get("complete", True)}),
            "intervals_without_gps": sum(1 for r in rows if not r.get("gps_fixes")),
            "imu_points_filled": sum({r["frame_base_us"]: r.get("imu_filled_in_frame") or 0 for r in rows}.values()),
            "roles_unavailable": [c for c in ROLE_COLUMNS if all(r.get(c) is None for r in rows)],
            # the drive's yaw fit (gforce.py): its sign is arbitrary per drive, so it is kept here
            # for corner directions to be compared across drives
            "lateral_signed": gf.signed,
            "yaw_axis": [_r(a, 4) for a in gf.yaw_axis] if gf.yaw_axis is not None else None,
        },
    }


def _quantiles(values: list[float]) -> dict[str, float]:
    v = sorted(values)

    def q(p: float) -> float:  # nearest rank
        return v[min(len(v) - 1, max(0, math.ceil(p * len(v)) - 1))]

    return {"p50": _r(q(0.5), 1), "p95": _r(q(0.95), 1), "max": _r(v[-1], 1)}


def processing(rows: list[dict[str, Any]], *, ended_at: datetime | None, first_summary_at: datetime | None,
               after_end_s: float | None = None) -> dict[str, Any] | None:
    """How far behind real time the drive ran (docs/plans/2026-11-03-processing-lag.md §2), per frame:

    - upload lag: kreceiver received the frame's last record - the frame's end on the phone;
    - pipeline lag: vehicle-state wrote its row - kreceiver received it;
    - summary_after_end_s: the drive's first summary - its end (session_end, phone clock).
      `after_end_s` carries an earlier value forward, so recomputing never moves it.

    None when no row has the times (rows written before they were stored).
    """
    frames: dict[int, tuple[datetime, datetime]] = {}
    for r in rows:
        if r.get("received_at") is not None and r.get("written_at") is not None:
            frames[r["frame_base_us"]] = (r["received_at"], r["written_at"])
    if not frames:
        return None
    upload = [received.timestamp() - (base / 1e6 + FRAME_S) for base, (received, _) in frames.items()]
    pipeline = [(written - received).total_seconds() for received, written in frames.values()]
    if after_end_s is None and ended_at is not None and first_summary_at is not None:
        after_end_s = (first_summary_at - ended_at).total_seconds()
    return {
        "frames_timed": len(frames),
        "upload_lag_s": _quantiles(upload),
        "pipeline_lag_s": _quantiles(pipeline),
        "summary_after_end_s": _r(after_end_s, 0),
    }


def one_line(source_session: str, m: dict[str, Any]) -> str:
    if m.get("empty"):
        return f"session {source_session}: no vehicle state rows"
    d, s = m["distance_km"], m["speed_kph"]
    mins, secs = divmod(int(m["duration_s"]), 60)
    return (
        f"session {source_session}: {d['gps']} km (GPS; CAN {d['can']}) in {mins}m{secs:02d}s, "
        f"moving {m['moving_s']:.0f}s at avg {s['avg_moving']} km/h, max {s['max_can']} km/h, "
        f"{m['stops']} stops, {m['brakes']['applications']} brake applications, {m['shifts']} shifts, "
        f"events {m['events']['hard_braking']}/{m['events']['hard_acceleration']}/{m['events']['sharp_cornering']} "
        f"(brake/accel/corner), {len(m['corners'])} corners, "
        f"road {m['road']['rated_km']} km rated, median {m['road']['median_rough']}, {len(m['road']['hits'])} hits, "
        f"quality {m['quality']['frames_used']}/{m['quality']['frames_received']} frames"
    )
