"""Seeds the real-stack test databases with synthetic drives. Everything here is made up:
coordinates start at the neutral point (10.0, 20.0) and no real place is involved.

Runs inside the registry container (its models, its database), with
services/vehicle_state/app mounted as `vsapp`, so the rows are written by the same code that
writes them in production. drive-summary (its own container) then summarises them for real.

- `stack-a`: the test driver's complete drive in "Test car": smooth, good, fair, rough and
  very rough stretches, a pothole on the smooth one, a hard stop, a right and a left corner.
- `stack-rec`: the test driver's drive still recording (frames arriving now, no end).
- `stack-empty`: the test driver's drive whose frames never arrived (no route, no summary).
- `stack-other`: another user's drive, which the test driver must not see (it isn't shared).

Plan step 2 (Cars, Tracks, Settings) adds: two DBCs; "Test car" on the first with a CAN filter;
"Second car" with a ×2.4 road scale; the driver's phone with an upload key and an old phone without one; a track the
driver added (outline and start line) and one the other user added, both by the neutral point.

Plan step 3 (sharing) adds: the driver shares `stack-a` with the other user and keeps a privacy
zone ("Home", 200 m) round its start, so the other user sees it without its first stretch;
`stack-shared`, the other user's drive in their "Roadster", which they share with the driver and
whose start is inside their own zone ("Other home", 150 m), so the driver sees it trimmed too.
"""

from __future__ import annotations

import math
import os
import random
import sys
import time
from datetime import UTC, datetime, timedelta

sys.path.insert(0, "/stack")

from app.db import SessionLocal  # noqa: E402
from app.models import (  # noqa: E402
    Dbc,
    Device,
    PrivacyZone,
    RecordingSession,
    SessionFrame,
    SessionSummary,
    Share,
    Track,
    User,
    Vehicle,
    VehicleRoadScale,
)
from vsapp.store import COLUMNS, Store  # noqa: E402

START = (10.0, 20.0)
M_PER_DEG = 111_195.0
DEVICE = "stack-phone"

# (seconds, target km/h, heading change over the stretch in degrees, road index m/s2 or None)
DRIVE_A = [
    (10, 0, 0, None),     # parked
    (15, 55, 0, 1.0),     # pulling away
    (30, 55, 0, 1.0),     # smooth (the pothole is in here)
    (30, 55, 0, 1.5),     # good
    (30, 55, 0, 1.95),    # fair
    (3, 22, 0, 1.95),     # hard stop to corner speed
    (6, 22, 90, 1.5),     # right corner
    (15, 60, 0, 1.5),
    (35, 60, 0, 2.4),     # rough
    (35, 60, 0, 3.2),     # very rough
    (8, 22, 0, 1.5),      # easy braking
    (6, 22, -90, 1.5),    # left corner
    (15, 45, 0, 1.95),
    (40, 45, 0, 1.95),
    (12, 0, 0, None),     # stopping
    (8, 0, 0, None),      # parked
]
POTHOLE_S = 40
HARD_STOP = (115, 118)
# the other user's drive: away from START, so the two users' zones don't overlap
SHARED_START = (10.02, 20.02)
DRIVE_SHARED = [
    (8, 0, 0, None),      # parked at the other user's home
    (20, 50, 0, 1.2),
    (12, 30, 60, 1.5),    # a corner
    (30, 50, 0, 1.95),
    (10, 0, 0, None),     # stopping
]


def simulate(plan, t0: datetime, rng: random.Random, pothole_s: int | None = None, hard=None,
             start: tuple[float, float] = START) -> list[dict]:
    rows, lat, lon, heading, v, odo, coolant = [], *start, 90.0, 0.0, 1000.0, 70.0
    s = 0
    for seconds, target_kph, turn, road in plan:
        for _ in range(seconds):
            target = target_kph / 3.6
            limit = 4.4 if hard and hard[0] <= s < hard[1] else 2.0  # m/s per second
            dv = max(-limit, min(2.5, target - v))
            v_prev, v = v, max(0.0, v + dv)
            yaw = turn / seconds  # deg/s
            heading = (heading + yaw) % 360
            mean_v = (v_prev + v) / 2
            lat += mean_v * math.cos(math.radians(heading)) / M_PER_DEG
            lon += mean_v * math.sin(math.radians(heading)) / (M_PER_DEG * math.cos(math.radians(lat)))
            odo += mean_v / 1000
            coolant = min(88.0, coolant + 0.08)
            kph = v * 3.6
            peak = None
            if road is not None and kph > 1:
                peak = road * (kph / 50.0) ** 0.62 * rng.uniform(0.92, 1.08)
                if pothole_s is not None and s == pothole_s:
                    peak = 11.5
            braking = dv < -0.5
            gear = None if kph < 1 else 1 if kph < 15 else 2 if kph < 30 else 3 if kph < 45 else 4 if kph < 58 else 5
            t = t0 + timedelta(seconds=s)
            rows.append({
                "t": t, "frame_base_us": int(t.timestamp() * 1_000_000),
                "speed_kph": round(kph, 2), "rpm": round(750 + kph * 32 * (1.6 if gear in (1, 2) else 1.0)),
                "throttle_pct": 0.0 if braking else (35.0 if dv > 0.3 else 14.0 if kph > 1 else 0.0),
                "brake_on": braking or kph < 1, "brake_kpa": (160.0 if dv < -3.5 else 70.0) if braking else 8.0,
                "gear": gear, "prndl": "P" if kph < 1 and (s < 10 or s > 400) else "D",
                "odometer_km": round(odo, 3), "coolant_c": round(coolant, 1),
                "lat": round(lat, 7), "lon": round(lon, 7), "alt_m": 200.0, "gps_speed_kph": round(kph, 2),
                "heading_deg": round(heading, 1), "num_sats": 12, "hdop": 0.8, "gps_fixes": 1,
                "gyro_mean": {"x": 0.0, "y": 0.0, "z": round(yaw, 3)},
                "imu_up": {"x": 0.0, "y": 0.0, "z": 1.0},
                "accel_cov": {"xx": 0.04, "yy": 0.04, "zz": round(((peak or 0.3) / 2.4) ** 2, 4),
                              "xy": 0.0, "xz": 0.0, "yz": 0.0},
                "accel_peaks": [{"x": 0.05, "y": 0.04, "z": round(peak or 0.3, 3), "ms": 420}],
                "imu_samples": 50, "imu_filled_in_frame": 0,
                "signals": {}, "signal_stats": {}, "carried": {}, "dbc": None, "complete": True,
                "received_at": t + timedelta(seconds=2), "written_at": t + timedelta(seconds=3),
            })
            s += 1
    return rows


def write_rows(store: Store, session: str, user_sub: str, vehicle_id: int | None, rows: list[dict],
               device: str = DEVICE) -> None:
    full = [{c: None for c in COLUMNS} | r | {"source_session": session, "device_id": device,
                                               "user_sub": user_sub, "vehicle_id": vehicle_id} for r in rows]
    store.write(full)


def main() -> int:
    store = Store({"dsn": os.environ["TIMESCALE_DATABASE_URL"]})
    store.connect()
    store.ensure_schema()
    rng = random.Random(7)
    now = datetime.now(UTC).replace(microsecond=0)

    with SessionLocal() as db:
        if db.query(User).filter(User.sub == "stack-sub-1").first() is not None:
            print("already seeded")
            return 0
        driver = User(name="Test Driver", email="driver@example.com", sub="stack-sub-1")
        other = User(name="Other Driver", email="other@example.com", sub="stack-sub-2")
        db.add_all([driver, other])
        db.flush()
        dbc_a = Dbc(name="Test DBC A", content="VERSION \"\"\n", sha256="a" * 64, notes="Made up for the tests")
        dbc_b = Dbc(name="Test DBC B", content="VERSION \"\"\n", sha256="b" * 64)
        db.add_all([dbc_a, dbc_b])
        db.flush()
        car = Vehicle(user_id=driver.id, name="Test car", year=2020, make="Make", model="Model", dbc_id=dbc_a.id,
                      can_filter=[0x0C9, 0x3E9])
        spare = Vehicle(user_id=driver.id, name="Second car")
        roadster = Vehicle(user_id=other.id, name="Roadster")
        db.add_all([car, spare, roadster])
        db.flush()
        # on the car without drives: a scale on "Test car" would re-rate stack-a, whose road levels the drive tests check
        db.add(VehicleRoadScale(vehicle_id=spare.id, valid_from=datetime(2026, 11, 24, tzinfo=UTC), scale=2.4,
                                note="test mount"))
        db.add_all([
            Device(device_id=DEVICE, display_name="Test phone", user_id=driver.id, source="app", last_seen_at=now,
                   upload_key="test public key", upload_key_sub=driver.sub, upload_key_at=now - timedelta(days=3)),
            Device(device_id="stack-old-phone", display_name="stack-old-phone", user_id=driver.id, source="app",
                   last_seen_at=now - timedelta(days=30)),
            Device(device_id="other-phone", display_name="Other phone", user_id=other.id, source="app",
                   last_seen_at=now, upload_key="other key", upload_key_sub=other.sub, upload_key_at=now),
        ])
        lat0, lon0 = START
        ring = [[lon0 + 0.01 + dx, lat0 + 0.01 + dy] for dx, dy in ((0, 0), (0.004, 0), (0.004, 0.002), (0, 0.002), (0, 0))]
        db.add_all([
            Track(name="Test Circuit", source="osm", added_by_user_id=driver.id,
                  geometry={"type": "Polygon", "coordinates": [ring]},
                  start_line={"type": "Feature", "properties": {},
                              "geometry": {"type": "Point", "coordinates": [lon0 + 0.012, lat0 + 0.01]}}),
            Track(name="Other Oval", source="osm", added_by_user_id=other.id,
                  geometry={"type": "LineString", "coordinates": [[lon0 + 0.3, lat0 + 0.3], [lon0 + 0.305, lat0 + 0.3],
                                                                  [lon0 + 0.305, lat0 + 0.303]]}),
        ])

        a_start = datetime(2026, 12, 1, 18, 0, tzinfo=UTC)
        a_rows = simulate(DRIVE_A, a_start, rng, pothole_s=POTHOLE_S, hard=HARD_STOP)
        rec_rows = simulate([(10, 0, 0, None), (20, 50, 0, 1.2), (60, 50, 0, 1.6)], now - timedelta(seconds=92), rng)
        shared_start = datetime(2026, 11, 20, 10, 0, tzinfo=UTC)
        shared_rows = simulate(DRIVE_SHARED, shared_start, rng, start=SHARED_START)

        sessions = {
            "stack-a": RecordingSession(source_session="stack-a", device_id=DEVICE, user_sub=driver.sub, mode="trip",
                                        vehicle_id=car.id, started_at=a_start,
                                        ended_at=a_start + timedelta(seconds=len(a_rows)), end_reason="user",
                                        frames_expected=len(a_rows), frames_received=len(a_rows),
                                        last_frame_received_at=a_start + timedelta(seconds=len(a_rows) + 2)),
            "stack-rec": RecordingSession(source_session="stack-rec", device_id=DEVICE, user_sub=driver.sub, mode="trip",
                                          vehicle_id=car.id, started_at=now - timedelta(seconds=92),
                                          frames_received=len(rec_rows), last_frame_received_at=now),
            "stack-empty": RecordingSession(source_session="stack-empty", device_id=DEVICE, user_sub=driver.sub,
                                            mode="trip", vehicle_id=car.id,
                                            started_at=datetime(2026, 11, 28, 9, 30, tzinfo=UTC),
                                            ended_at=datetime(2026, 11, 28, 9, 50, tzinfo=UTC), end_reason="user",
                                            frames_expected=12, frames_received=0),
            "stack-other": RecordingSession(source_session="stack-other", device_id="other-phone", user_sub=other.sub,
                                            mode="trip", started_at=datetime(2026, 12, 2, 8, 0, tzinfo=UTC),
                                            ended_at=datetime(2026, 12, 2, 8, 20, tzinfo=UTC), frames_expected=5,
                                            frames_received=5),
            "stack-shared": RecordingSession(source_session="stack-shared", device_id="other-phone", user_sub=other.sub,
                                             mode="trip", vehicle_id=roadster.id, started_at=shared_start,
                                             ended_at=shared_start + timedelta(seconds=len(shared_rows)),
                                             end_reason="user", frames_expected=len(shared_rows),
                                             frames_received=len(shared_rows),
                                             last_frame_received_at=shared_start + timedelta(seconds=len(shared_rows) + 2)),
        }
        db.add_all(sessions.values())
        db.flush()
        for key, rows in (("stack-a", a_rows), ("stack-rec", rec_rows), ("stack-shared", shared_rows)):
            db.add_all(SessionFrame(session_pk=sessions[key].id, base_timestamp_us=r["frame_base_us"], gps=1, imu=50,
                                    can=20, received_at=r["received_at"]) for r in rows)
        db.add_all([
            PrivacyZone(owner_id=driver.id, name="Home", lat=START[0], lon=START[1], radius_m=200,
                        shift_north_m=90, shift_east_m=-60),
            PrivacyZone(owner_id=other.id, name="Other home", lat=SHARED_START[0], lon=SHARED_START[1], radius_m=150,
                        shift_north_m=-40, shift_east_m=100),
            Share(owner_id=driver.id, grantee_id=other.id, session_pk=sessions["stack-a"].id),
            Share(owner_id=other.id, grantee_id=driver.id, session_pk=sessions["stack-shared"].id, include_live=True),
        ])
        db.commit()
        write_rows(store, "stack-a", driver.sub, car.id, a_rows)
        write_rows(store, "stack-rec", driver.sub, car.id, rec_rows)
        a_pk = sessions["stack-a"].id
        shared_pk = sessions["stack-shared"].id
        # vehicle_state's device column is the session's device
        write_rows(store, "stack-shared", other.sub, roadster.id, shared_rows, device="other-phone")

    # drive-summary runs every few seconds in the stack; wait for its summaries of stack-a and stack-shared
    deadline = time.monotonic() + 120
    while time.monotonic() < deadline:
        with SessionLocal() as db:
            if all(db.get(SessionSummary, pk) is not None for pk in (a_pk, shared_pk)):
                print(f"seeded: stack-a ({len(a_rows)} rows) and stack-shared ({len(shared_rows)} rows) have summaries")
                return 0
        time.sleep(2)
    print("drive-summary did not summarise stack-a and stack-shared in time", file=sys.stderr)
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
