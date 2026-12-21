"""Recording-session state, derived on read (docs/plans/2026-11-03-recording-sessions.md).

- open:         started, no session_end yet, frames still arriving
- unterminated: no session_end and nothing heard for UNTERMINATED_AFTER
- complete:     session_end seen and every frame it counted reached the pipeline
- incomplete:   session_end seen, some frames missing (a backfill could add them)

Some loss is expected on a phone link, so completeness_pct says how much arrived
rather than treating anything short of 100 % as a failure.
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Any

from sqlalchemy import and_, func
from sqlalchemy.orm import Session
from sqlalchemy.sql.elements import ColumnElement

from app.models import RecordingSession, VehicleRoadScale
from app.services.gforce import g_forces
from app.services.road import Road, road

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


# the vehicle_state columns those values come from
TRACK_SOURCE = ("t", "lat", "lon", "speed_kph", "gps_speed_kph", "rpm", "throttle_pct", "brake_on", "gear", "prndl",
                "brake_kpa", "heading_deg", "gyro_mean", "imu_samples", "imu_up", "accel_cov", "accel_peaks")


def fetch_rows(conn: Any, source_session: str, device_id: str, columns: Sequence[str] = TRACK_SOURCE,
               written_since: datetime | None = None) -> list[dict[str, Any]]:
    """A session's vehicle_state rows from Timescale (a psycopg2 connection), in time order;
    with `written_since`, only those written from then on."""
    from psycopg2 import sql

    query = sql.SQL("SELECT {} FROM telemetry.vehicle_state WHERE source_session = %s AND device_id = %s").format(
        sql.SQL(", ").join(map(sql.Identifier, columns)))
    args: list[Any] = [source_session, device_id]
    if written_since is not None:
        query += sql.SQL(" AND written_at >= %s")
        args.append(written_since)
    with conn.cursor() as cur:
        cur.execute(query + sql.SQL(" ORDER BY t"), args)
        return [dict(zip(columns, row)) for row in cur.fetchall()]


def track_rows(rows: list[dict[str, Any]], road_scale: float = 1.0) -> tuple[list[list], Road]:
    """Every row's values in TRACK_COLUMNS order, GPS fix or not, and the road they were rated
    by: seconds from the first row, lat, lon, speed (CAN, else GPS), the vehicle's role columns
    (null where its DBC maps nothing), g (gforce.py: lon_g + speeding up, lat_g + turning
    right; lat_g null when the drive's GPS headings can't tell left from right), and the road
    (road.py, on the vehicle's road_scale): `road` the level 1-5 and `rough` the smoothed
    index, null where the row isn't rated. `rows` is a whole drive in time order: a row's
    neighbours set its g and its road."""
    g = g_forces(rows)
    lateral = g.lateral if g.signed else [None] * len(rows)
    rd = road(rows, g.yaw_axis, road_scale)

    def r1(x):
        return None if x is None else round(float(x), 1)

    def r2(x):
        return None if x is None else round(float(x), 2)

    return [
        [round((r["t"] - rows[0]["t"]).total_seconds(), 1), r["lat"], r["lon"],
         r1(r["speed_kph"] if r["speed_kph"] is not None else r["gps_speed_kph"]), r1(r["rpm"]), r1(r["throttle_pct"]),
         r["brake_on"], r1(r["gear"]), r["prndl"], r1(r["brake_kpa"]), r2(lon_g), r2(lat_g), level, r2(rough)]
        for r, lon_g, lat_g, level, rough in zip(rows, g.longitudinal, lateral, rd.level, rd.rough)
    ], rd


def fetch_track(database_url: str, source_session: str, device_id: str, road_scale: float = 1.0) -> list[list]:
    """A session's route: its track_rows that have a GPS fix."""
    import psycopg2

    with psycopg2.connect(database_url) as conn:
        rows, _ = track_rows(fetch_rows(conn, source_session, device_id), road_scale)
    i_lat, i_lon = TRACK_COLUMNS.index("lat"), TRACK_COLUMNS.index("lon")
    return [r for r in rows if r[i_lat] is not None and r[i_lon] is not None]


def road_scale_of(db: Session, row: RecordingSession) -> float:
    """The road scale a drive uses: its vehicle's latest from on or before its start (the
    query drive-summary runs too), 1.0 without one."""
    if row.vehicle_id is None:
        return 1.0
    at = row.started_at or row.created_at
    hit = (db.query(VehicleRoadScale.scale)
           .filter(VehicleRoadScale.vehicle_id == row.vehicle_id, VehicleRoadScale.valid_from <= at)
           .order_by(VehicleRoadScale.valid_from.desc()).first())
    return hit[0] if hit else 1.0


def delete_vehicle_state(database_url: str, source_session: str, device_id: str) -> int:
    """Delete a session's vehicle_state rows from Timescale; returns how many."""
    import psycopg2

    with psycopg2.connect(database_url) as conn, conn.cursor() as cur:
        cur.execute("DELETE FROM telemetry.vehicle_state WHERE source_session = %s AND device_id = %s",
                    (source_session, device_id))
        return cur.rowcount
