"""Recording-session state, derived on read (docs/plans/2026-11-03-recording-sessions.md).

- open:         started, no session_end yet, frames still arriving
- unterminated: no session_end and nothing heard for UNTERMINATED_AFTER
- complete:     session_end seen and every frame it counted reached the pipeline
- incomplete:   session_end seen, some frames missing (a backfill could add them)

Some loss is expected on a phone link, so completeness_pct says how much arrived
rather than treating anything short of 100 % as a failure.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timedelta

from sqlalchemy import and_, func
from sqlalchemy.sql.elements import ColumnElement

from app.models import RecordingSession

UNTERMINATED_AFTER = timedelta(minutes=30)


def is_open(*, ended_at: datetime | None, started_at: datetime | None, last_frame_received_at: datetime | None,
            now: datetime) -> bool:
    """Still recording: no end, and heard from within UNTERMINATED_AFTER."""
    heard = max((t for t in (last_frame_received_at, started_at) if t is not None), default=None)
    return ended_at is None and heard is not None and now - heard <= UNTERMINATED_AFTER


def open_sessions(now: datetime) -> ColumnElement[bool]:
    """is_open() as a condition on RecordingSession."""
    heard = func.greatest(RecordingSession.last_frame_received_at, RecordingSession.started_at)  # skips a null
    return and_(RecordingSession.ended_at.is_(None), func.coalesce(heard >= now - UNTERMINATED_AFTER, False))


@dataclass(frozen=True)
class SessionState:
    state: str
    completeness_pct: float | None


def derive_state(
    *,
    ended_at: datetime | None,
    frames_expected: int | None,
    frames_received: int,
    started_at: datetime | None,
    last_frame_received_at: datetime | None,
    now: datetime,
) -> SessionState:
    pct = None
    if frames_expected:
        pct = round(min(frames_received, frames_expected) * 100.0 / frames_expected, 1)
    elif frames_expected == 0:
        pct = 100.0
    if ended_at is not None:
        complete = frames_expected is not None and frames_received >= frames_expected
        return SessionState("complete" if complete else "incomplete", pct)
    recording = is_open(ended_at=None, started_at=started_at, last_frame_received_at=last_frame_received_at, now=now)
    return SessionState("open" if recording else "unterminated", pct)


TRACK_COLUMNS = ["s", "lat", "lon", "speed_kph", "rpm", "throttle_pct", "brake_on", "gear", "prndl", "brake_kpa",
                 "lon_g", "lat_g", "road", "rough"]


def fetch_track(database_url: str, source_session: str, device_id: str, road_scale: float = 1.0) -> list[list]:
    """A session's route from Timescale vehicle_state, one row per interval with a GPS
    fix, in TRACK_COLUMNS order: seconds from the first row, lat, lon, speed (CAN, else
    GPS), the vehicle's role columns (null where its DBC maps nothing), and g (gforce.py:
    lon_g + speeding up, lat_g + turning right; lat_g null when the drive's GPS headings
    can't tell left from right), and the road (road.py, on the vehicle's road_scale): `road` the
    level 1-5 and `rough` the smoothed index, null where the row isn't rated."""
    import psycopg2

    from app.services.gforce import g_forces
    from app.services.road import road

    query = """
        SELECT extract(epoch FROM t - min(t) OVER ()) AS s, lat, lon, speed_kph, gps_speed_kph,
               rpm, throttle_pct, brake_on, gear, prndl, brake_kpa, heading_deg, gyro_mean,
               imu_samples, imu_up, accel_cov, accel_peaks
        FROM telemetry.vehicle_state
        WHERE source_session = %s AND device_id = %s
        ORDER BY t
    """
    with psycopg2.connect(database_url) as conn, conn.cursor() as cur:
        cur.execute(query, (source_session, device_id))
        rows = cur.fetchall()

    # g over every row, fix or not: a row's neighbours set its longitudinal g
    g = g_forces([
        {"t": float(s), "speed_kph": kph, "gps_speed_kph": gps_kph, "heading_deg": heading, "gyro_mean": gyro}
        for s, _, _, kph, gps_kph, *_, heading, gyro, _, _, _, _ in rows
    ])
    lateral = g.lateral if g.signed else [None] * len(rows)
    # the road over every row too: a row's neighbours set its smoothed index
    rd = road([
        {"t": float(s), "speed_kph": kph, "gps_speed_kph": gps_kph, "imu_samples": samples, "imu_up": up,
         "accel_cov": cov, "accel_peaks": peaks}
        for s, _, _, kph, gps_kph, *_, samples, up, cov, peaks in rows
    ], g.yaw_axis, road_scale)

    def r1(x):
        return None if x is None else round(float(x), 1)

    def r2(x):
        return None if x is None else round(float(x), 2)

    return [
        [round(float(s), 1), lat, lon, r1(kph if kph is not None else gps_kph), r1(rpm), r1(throttle), brake, r1(gear),
         prndl, r1(brake_kpa), r2(lon_g), r2(lat_g), level, r2(rough)]
        for (s, lat, lon, kph, gps_kph, rpm, throttle, brake, gear, prndl, brake_kpa, *_), lon_g, lat_g, level, rough
        in zip(rows, g.longitudinal, lateral, rd.level, rd.rough)
        if lat is not None and lon is not None
    ]


def delete_vehicle_state(database_url: str, source_session: str, device_id: str) -> int:
    """Delete a session's vehicle_state rows from Timescale; returns how many."""
    import psycopg2

    with psycopg2.connect(database_url) as conn, conn.cursor() as cur:
        cur.execute("DELETE FROM telemetry.vehicle_state WHERE source_session = %s AND device_id = %s",
                    (source_session, device_id))
        return cur.rowcount
