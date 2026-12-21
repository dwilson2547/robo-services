"""Records a synthetic drive in the test stack as it happens, for the live view: rows go in
one a second, a few seconds behind the car, as vehicle_state writes them in production.

    docker compose exec registry python /stack/seed/record.py drive stack-live --so-far 60 --seconds 90
    docker compose exec registry python /stack/seed/record.py end stack-live

`drive` starts the test driver's drive in "Test car", away from their privacy zone, with
`--so-far` seconds already in, and goes on until it is `--seconds` long. `--gap 80 20` is a phone
without signal: 80 s into the drive nothing arrives for 20 s, then all of it at once.
`--from-home` starts it inside the zone instead. The drive is still open afterwards; `end` ends
it, and makes its last frame old enough for drive-summary (2 minutes) to summarise it at once.
"""

from __future__ import annotations

import argparse
import itertools
import os
import random
import time
from datetime import UTC, datetime, timedelta

from seed import DEVICE, START, Store, simulate, write_rows

from app.db import SessionLocal
from app.models import RecordingSession, User, Vehicle

AWAY = (START[0] + 0.05, START[1] + 0.05)
BEHIND_S = 4  # how long a second takes from the car to its row (measured in production: 5 to 6 s)

# one lap round a block, starting from standstill the first time
LAP = [(18, 50, 0, 1.2), (6, 22, 90, 1.5), (18, 55, 0, 1.95), (6, 22, 90, 1.5),
       (18, 50, 0, 2.6), (6, 22, 90, 1.5), (18, 55, 0, 1.2), (6, 22, 90, 1.5)]


def drive_plan(seconds: int) -> list[tuple]:
    plan, total = [(6, 0, 0, None)], 6
    for part in itertools.cycle(LAP):
        if total >= seconds:
            return plan
        plan.append(part)
        total += part[0]


def drive(args: argparse.Namespace, store: Store) -> None:
    start = datetime.now(UTC).replace(microsecond=0) - timedelta(seconds=args.so_far + BEHIND_S)
    rows = simulate(drive_plan(args.seconds), start, random.Random(3), start=START if args.from_home else AWAY)[:args.seconds]
    with SessionLocal() as db:
        driver = db.query(User).filter(User.sub == "stack-sub-1").one()
        car = db.query(Vehicle).filter(Vehicle.name == "Test car").one()
        sub, car_id = driver.sub, car.id
        db.add(RecordingSession(source_session=args.session, device_id=DEVICE, user_sub=sub, mode="trip",
                                vehicle_id=car_id, started_at=start, frames_received=0,
                                last_frame_received_at=datetime.now(UTC)))
        db.commit()
    sent = 0
    gap_at, gap_s = args.gap or (args.seconds, 0)
    while sent < len(rows):
        now = datetime.now(UTC)
        due = min(len(rows), int((now - start).total_seconds()) - BEHIND_S)
        if gap_at < due < gap_at + gap_s:
            due = gap_at
        if due > sent:
            write_rows(store, args.session, sub, car_id, [r | {"written_at": now} for r in rows[sent:due]])
            sent = due
            with SessionLocal() as db:
                recording = db.query(RecordingSession).filter_by(source_session=args.session).one()
                recording.frames_received = sent
                recording.last_frame_received_at = now
                db.commit()
        time.sleep(0.5)


def end(args: argparse.Namespace, _store: Store) -> None:
    now = datetime.now(UTC)
    with SessionLocal() as db:
        recording = db.query(RecordingSession).filter_by(source_session=args.session).one()
        recording.ended_at, recording.end_reason = now, "user"
        recording.frames_expected = recording.frames_received
        recording.last_frame_received_at = now - timedelta(minutes=3)
        db.commit()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(required=True)
    start = commands.add_parser("drive")
    start.add_argument("session")
    start.add_argument("--so-far", type=int, default=60)
    start.add_argument("--seconds", type=int, default=120)
    start.add_argument("--gap", type=int, nargs=2, metavar=("AT_S", "FOR_S"))
    start.add_argument("--from-home", action="store_true")
    start.set_defaults(run=drive)
    stop = commands.add_parser("end")
    stop.add_argument("session")
    stop.set_defaults(run=end)
    args = parser.parse_args()
    store = Store({"dsn": os.environ["TIMESCALE_DATABASE_URL"]})
    store.connect()
    args.run(args, store)


if __name__ == "__main__":
    main()
