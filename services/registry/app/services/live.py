"""Watching a drive while it is being recorded: its seconds as a stream of server-sent
events (docs/plans/2026-12-20-canstream-web.md, step 4).

Each viewer is sent the drive so far, then every second that is new, changed or gone. A
second changes after it was first written: its g needs the one after it, the drive's axes and
the road around it settle as more arrives, and a catch-up can put seconds in before it. So
the whole drive is worked out again whenever rows arrive (43 ms for an hour's drive, 230 ms
for five, measured 2026-12-21), and what a viewer has always equals what /track gives.

New rows are found by `written_at`, not by their time in the drive: rows that arrive late are
older than ones already sent. A drive's rows are kept in memory while someone watches it,
once for all its viewers. That, and who is watching, is this process's own: the registry runs
as one process (one replica, one worker)."""

import asyncio
import json
import logging
import threading
import time
from collections.abc import AsyncIterator
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any

import psycopg2
from fastapi import HTTPException
from starlette.concurrency import run_in_threadpool

from app.config import settings
from app.db import SessionLocal
from app.models import User
from app.services.road import ROW_S, hit_position
from app.services.sessions import (
    TRACK_COLUMNS,
    TRACK_SOURCE,
    fetch_rows,
    is_open,
    road_scale_of,
    track_rows,
)
from app.services.sharing import hidden_area, readable_session, trim_moments, trim_track

log = logging.getLogger("registry.live")

LIVE_COLUMNS = [*TRACK_COLUMNS, "coolant_c", "imu_samples"]
_SOURCE = (*TRACK_SOURCE, "gps_fixes", "coolant_c", "written_at")
_S, _LAT, _LON = (LIVE_COLUMNS.index(c) for c in ("s", "lat", "lon"))

TICK_S = 1.0  # how often a drive's rows are looked at: vehicle_state writes one a second
RECHECK_S = 5.0  # how often a viewer's access and the drive's end are looked at
HEARTBEAT_S = 10.0  # the longest silence: keeps proxies from closing the stream (Cloudflare: 100 s)
# Rows are read again this far back: one written just before the last look may have been committed after it
OVERLAP = timedelta(seconds=10)
# A drive's last rows are in once none has come for this long after its end: vehicle_state gives
# up on a second's missing part after 10 s (VEHICLE_STATE_GRACE_S)
SETTLE_S = 12.0
SETTLE_MAX_S = 60.0  # ... or this long after its end was seen, with rows still coming
# A Timescale that doesn't answer holds one worker thread this long, not for ever: the stream then
# stops, and the page connects again. The connection's own limits, for when nothing answers at all
QUERY_MAX_S = 10.0
CONNECTION = {"connect_timeout": 5, "keepalives_idle": 5, "keepalives_interval": 2, "keepalives_count": 3,
              "tcp_user_timeout": 10_000}
# Through an owner's zones, seconds without a fix are left out. A fix often skips one, so the car is
# out of sight only once it has had none for this long (as the page's FRESH_S)
NO_FIX_S = 5.0
# Working a drive out rests this many times as long as it took: a very long drive then updates
# every second or two instead of keeping the registry busy
REST = 4


@dataclass(frozen=True)
class Look:
    """A drive as of one look at its rows."""

    rows: list[list]  # LIVE_COLUMNS, one per second, GPS fix or not
    hits: list[dict[str, Any]]  # as in the drive summary: s, lat, lon, peak_g, kph
    newest: datetime | None = None  # the newest second's start
    written: datetime | None = None  # when the last row was written


class Feed:
    """One drive's rows, for everyone watching it. `look` may be called from several threads."""

    def __init__(self, source_session: str, device_id: str) -> None:
        self.source_session, self.device_id = source_session, device_id
        self.views: set[View] = set()  # kept by _join and _leave
        self._lock = threading.Lock()
        self._conn: Any = None
        self._rows: dict[datetime, dict[str, Any]] = {}
        self._road_scale = 1.0
        self._written: datetime | None = None
        self._stale = False
        self._read_at = self._worked_at = float("-inf")
        self._cost_s = 0.0
        self._look = Look([], [])

    def look(self, road_scale: float) -> Look:
        if not self._lock.acquire(timeout=QUERY_MAX_S):
            raise TimeoutError("another look at this drive is taking too long")
        try:
            if road_scale != self._road_scale:
                self._road_scale, self._stale = road_scale, bool(self._rows)
            now = time.monotonic()
            if now - self._read_at >= TICK_S / 2:  # another viewer's read a moment ago is as good
                self._read()
                self._read_at = now
            if self._stale and now - self._worked_at >= REST * self._cost_s:
                started = time.monotonic()
                self._look = self._work_out()
                self._stale = False
                self._worked_at = time.monotonic()
                self._cost_s = self._worked_at - started
            return self._look
        finally:
            self._lock.release()

    def _read(self) -> None:
        since = None if self._written is None else self._written - OVERLAP
        try:
            if self._conn is None:
                self._conn = psycopg2.connect(settings.timescale_database_url, **CONNECTION)
                self._conn.set_session(readonly=True, autocommit=True)
                with self._conn.cursor() as cur:
                    cur.execute("SELECT set_config('statement_timeout', %s, false)", (str(int(QUERY_MAX_S * 1000)),))
            rows = fetch_rows(self._conn, self.source_session, self.device_id, _SOURCE, since)
        except psycopg2.Error:
            self.close()
            raise
        for row in rows:
            if self._rows.get(row["t"]) != row:
                self._rows[row["t"]] = row
                self._stale = True
            if row["written_at"] is not None and (self._written is None or row["written_at"] > self._written):
                self._written = row["written_at"]

    def _work_out(self) -> Look:
        rows = [self._rows[t] for t in sorted(self._rows)]
        values, road = track_rows(rows, self._road_scale)
        for value, row in zip(values, rows):
            value += [None if row["coolant_c"] is None else round(row["coolant_c"], 1), row["imu_samples"]]
        hits = []
        for hit in road.hits:
            at = hit_position(rows, hit)
            hits.append({"s": round((rows[hit.row]["t"] - rows[0]["t"]).total_seconds() + hit.ms / 1000, 1),
                         "lat": at and round(at[0], 6), "lon": at and round(at[1], 6),
                         "peak_g": round(hit.peak_g, 2), "kph": round(hit.kph, 1)})
        return Look(values, hits, rows[-1]["t"], self._written)

    def close(self) -> None:
        if self._conn is not None:
            self._conn.close()
            self._conn = None


_feeds: dict[tuple[str, str], Feed] = {}
_feeds_lock = threading.Lock()


def _join(view: "View") -> Feed:
    with _feeds_lock:
        feed = _feeds.setdefault(view.key, Feed(*view.key))
        feed.views.add(view)
        return feed


def _leave(view: "View") -> None:
    with _feeds_lock:
        feed = _feeds.get(view.key)
        if feed is None:
            return
        feed.views.discard(view)
        if not feed.views:
            del _feeds[view.key]
            feed.close()


def watching(source_session: str, device_id: str) -> list[str]:
    """The names of the people watching a drive now, other than its owner."""
    with _feeds_lock:
        feed = _feeds.get((source_session, device_id))
        people = {v.user_id: v.name for v in feed.views if not v.mine} if feed else {}
    return sorted(people.values())


def _event(name: str, body: dict[str, Any]) -> str:
    return f"event: {name}\ndata: {json.dumps(body, separators=(',', ':'))}\n\n"


def _ago(at: datetime | None) -> float | None:
    return None if at is None else round(max((datetime.now(UTC) - at).total_seconds(), 0.0), 1)


class View:
    """One person watching one drive: what they may see, what they have been sent, and what
    to send next. `step` runs in a worker thread, one at a time."""

    def __init__(self, source_session: str, user_id: int, until: datetime) -> None:
        """404 when the user may not watch the drive. The view ends at `until`, when their
        sign-in runs out."""
        self.source_session, self.user_id, self.until = source_session, user_id, until
        self._feed: Feed | None = None
        self._look: Look | None = None  # the last one gone through
        self._sent: dict[float, list] = {}
        self._hits: list[dict[str, Any]] = []
        self._said: dict[str, Any] | None = None  # the last message's withheld and watching
        self._said_at = float("-inf")
        self._ended_seen_at: float | None = None
        self._check()

    def _check(self) -> None:
        """What the user may see now, and whether the drive is still going."""
        now = datetime.now(UTC)
        with SessionLocal() as db:
            user = db.get_one(User, self.user_id)
            reading = readable_session(db, user, self.source_session, now)
            row = reading.row
            self.key = (row.source_session, row.device_id)
            self.name = user.name
            self.mine = reading.owner is None
            self.road_scale = road_scale_of(db, row)
            self._ended = row.ended_at is not None
            self._open = is_open(ended_at=row.ended_at, started_at=row.started_at,
                                 last_frame_received_at=row.last_frame_received_at, now=now)
            areas = [hidden_area(z) for z in reading.zones]
        if self._look is not None and areas != self._areas:
            self._look = None  # go through the drive again with the owner's new zones
        self._zones, self._areas = reading.zones, areas
        self._checked_at = time.monotonic()

    def step(self) -> tuple[str | None, bool]:
        """What to send now, if anything, and whether it is the last."""
        if datetime.now(UTC) >= self.until:
            return _event("end", {"reason": "renew"}), True
        if time.monotonic() - self._checked_at >= RECHECK_S:
            try:
                self._check()
            except HTTPException:
                return _event("end", {"reason": "gone"}), True
        if self._feed is None:
            self._feed = _join(self)
        look = self._feed.look(self.road_scale)
        over = self._over(look)  # before the news, so the last rows go out with the end
        news = self._news(look)
        return ((news or "") + _event("end", {"reason": "over"}), True) if over else (news, False)

    def _over(self, look: Look) -> bool:
        if self._open:
            return False
        if not self._ended:
            return True  # it never said it ended, and has been silent for half an hour
        now = time.monotonic()
        if self._ended_seen_at is None:
            self._ended_seen_at = now
        quiet_s = _ago(look.written)
        return quiet_s is None or quiet_s >= SETTLE_S or now - self._ended_seen_at >= SETTLE_MAX_S

    def _news(self, look: Look) -> str | None:
        first = self._said is None
        body: dict[str, Any] = {"columns": LIVE_COLUMNS} if first else {}
        rows, gone = [], []
        if look is not self._look:
            seen, hits = self._visible(look)
            now = {r[_S]: r for r in seen}
            rows = [r for s, r in now.items() if self._sent.get(s) != r]
            gone = [s for s in self._sent if s not in now]
            if first or hits != self._hits:
                body["hits"] = hits
            self._look, self._sent, self._hits = look, now, hits
        said = {"withheld": self._withheld(look),
                "watching": watching(*self.key) if self.mine else []}
        recent = time.monotonic() - self._said_at < HEARTBEAT_S
        if not first and not rows and not gone and "hits" not in body and said == self._said and recent:
            return None
        self._said, self._said_at = said, time.monotonic()
        behind = None if look.newest is None else _ago(look.newest + timedelta(seconds=ROW_S))
        return _event("start" if first else "update",
                      {**body, "rows": rows, "gone": gone, "behind_s": behind, "quiet_s": _ago(look.written), **said})

    def _withheld(self, look: Look) -> bool:
        """Whether the car is out of this person's sight now: where it last had a fix is in a
        zone, or it has had none for a while."""
        if not self._zones or not look.rows:
            return False
        last_fix = next((r[_S] for r in reversed(look.rows) if r[_LAT] is not None and r[_LON] is not None), None)
        return last_fix not in self._sent or look.rows[-1][_S] - last_fix > NO_FIX_S

    def _visible(self, look: Look) -> tuple[list[list], list[dict[str, Any]]]:
        """The drive as this person may see it. Through zones, what has no GPS position is left
        out: nothing says whether it was inside one."""
        if not self._zones:
            return look.rows, look.hits
        rows = [r for r in look.rows if r[_LAT] is not None and r[_LON] is not None]
        hits = [h for h in look.hits if h["lat"] is not None]
        return trim_track(LIVE_COLUMNS, rows, self._zones), trim_moments(hits, self._zones)

    def close(self) -> None:
        if self._feed is not None:
            _leave(self)
            self._feed = None


async def events(view: View) -> AsyncIterator[str]:
    """The view as server-sent events: `start` (the drive so far), `update`s, and `end` with
    its reason: `over` (the drive ended), `gone` (it can't be watched any more) or `renew` (the
    sign-in ran out: connect again with a new one)."""
    try:
        over = False
        while not over:
            message, over = await run_in_threadpool(view.step)
            if message:
                yield message
            if not over:
                await asyncio.sleep(TICK_S)
    except Exception:  # e.g. Timescale is away: the stream stops without an `end`, and the page connects again
        log.warning("the live view of session %s stopped", view.source_session, exc_info=True)
    finally:
        view.close()
