"""Watching a drive while it is recorded (app/services/live.py): what each viewer is sent as
rows arrive the way vehicle_state writes them, and when the stream ends.

The scenarios step a View by hand, with no waiting between looks; the last ones read the real
stream from a running server. Needs a Postgres, as tests/test_sharing.py does."""

import json
import math
import os
import threading
import time
from datetime import UTC, datetime, timedelta

import pytest

URL = os.environ.get("TEST_DATABASE_URL")
pytestmark = pytest.mark.skipif(not URL or os.environ.get("DATABASE_URL") != URL,
                                reason="needs TEST_DATABASE_URL (and DATABASE_URL set to it)")

if URL and os.environ.get("DATABASE_URL") == URL:
    import psycopg2
    import requests
    import uvicorn
    from people import (  # noqa: F401 - setup runs before every test
        FRIEND, OWNER, STRANGER, bearer, car, client, drive, make_vehicle_state, recording, setup, share, sign_in,
    )
    from sqlalchemy import text

    from app.config import settings
    from app.db import engine
    from app.main import app
    from app.services import live
    from app.services.live import LIVE_COLUMNS, View

ZONE = {"name": "Home", "lat": 10.0, "lon": 20.0, "radius_m": 200}
S, LAT, LON = (LIVE_COLUMNS.index(c) for c in ("s", "lat", "lon")) if URL else (0, 1, 2)


@pytest.fixture(autouse=True)
def quick(monkeypatch):
    """vehicle_state in the test database, and a View that looks, checks and settles without waiting."""
    monkeypatch.setattr(settings, "timescale_database_url", URL)
    for name, value in {"TICK_S": 0.0, "RECHECK_S": 0.0, "REST": 0}.items():
        monkeypatch.setattr(live, name, value)
    make_vehicle_state()
    yield
    assert not live._feeds, "a view was left open"


def t0():
    """The drive's first second: 10 minutes ago, as recording() starts it."""
    return (datetime.now(UTC) - timedelta(minutes=10)).replace(microsecond=0)


def second(i, **changes):
    """One second of a drive north along lon 20 from 9.996, ~22 m a second, weaving, on a rough
    road: enough for its g and road to be worked out, and to settle as more seconds arrive."""
    turn = 12 * math.sin(i / 6)
    return {"lat": 9.996 + 0.0002 * i, "lon": 20.0, "speed_kph": 60 + 10 * math.sin(i / 9), "rpm": 2000 + i,
            "heading_deg": (72 * (1 - math.cos(i / 6))) % 360, "gyro_mean": {"x": 0.2, "y": 0.1, "z": -turn},
            "imu_samples": 50, "imu_up": {"x": 0.0, "y": 0.02 * math.sin(i), "z": 1.0},
            "accel_cov": {"xx": 0.1, "yy": 0.1, "zz": 0.2, "xy": 0.0, "xz": 0.0, "yz": 0.0},
            "accel_peaks": [{"x": 0.0, "y": 0.0, "z": 1.5 + 0.8 * math.sin(i / 11), "ms": 500}],
            "gps_fixes": 1, "coolant_c": 88.04, **changes}


def write(start, seconds, session="101", written="now()", **changes):
    """The rows vehicle_state writes for these seconds, or writes again."""
    with engine.begin() as c:
        for i in seconds:
            row = second(i, **changes)
            values = {k: json.dumps(v) if isinstance(v, dict | list) else v for k, v in row.items()}
            c.execute(text(f"INSERT INTO telemetry.vehicle_state (t, source_session, device_id, written_at, {', '.join(row)})"
                           f" VALUES (:t, :session, 'phone', {written}, {', '.join(f':{k}' for k in row)})"
                           " ON CONFLICT (source_session, device_id, t) DO UPDATE SET written_at = EXCLUDED.written_at, "
                           + ", ".join(f"{k} = EXCLUDED.{k}" for k in row)),
                      {**values, "t": start + timedelta(seconds=i), "session": session})


def end(session="101", ago="0 seconds"):
    with engine.begin() as c:
        c.execute(text(f"UPDATE sessions SET ended_at = now() - interval '{ago}', end_reason = 'user' WHERE source_session = :s"),
                  {"s": session})


def parse(stream):
    """[(event, data)] from what the stream sent."""
    out = []
    for block in stream.strip().split("\n\n"):
        if block:
            name, data = block.split("\n")
            out.append((name.removeprefix("event: "), json.loads(data.removeprefix("data: "))))
    return out


class Page:
    """A viewer's page: keeps what it is sent as the website does (src/lib/live.ts)."""

    def __init__(self, user_id, session="101", until=None):
        self.view = View(session, user_id, until or datetime.now(UTC) + timedelta(minutes=5))
        self.rows, self.hits, self.said, self.ended = {}, [], {}, None

    def step(self):
        """One look; returns the events it sent."""
        message, last = self.view.step()
        events = parse(message or "")
        for name, data in events:
            if name == "end":
                self.ended = data["reason"]
                continue
            if name == "start":
                self.rows = {}
                assert data["columns"] == LIVE_COLUMNS
            for s in data["gone"]:
                del self.rows[s]
            self.rows.update({r[S]: r for r in data["rows"]})
            self.hits = data.get("hits", self.hits)
            self.said = data
        assert last == (self.ended is not None)
        return events

    def route(self):
        """What the page holds, as /track gives it: in order, only seconds with a fix, less the live columns."""
        return [r[:len(LIVE_COLUMNS) - 2] for _, r in sorted(self.rows.items()) if r[LAT] is not None]

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.view.close()


def track(headers, session="101"):
    return client.get(f"/api/app/sessions/{session}/track", headers=headers).json()["rows"]


def test_a_page_always_holds_what_the_track_gives_however_the_rows_arrive():
    owner_id, = sign_in("sub-owner")
    start = t0()
    recording("101")
    with Page(owner_id) as page:
        first = page.step()  # nothing recorded yet
        assert [(n, d["rows"], d["behind_s"], d["quiet_s"]) for n, d in first] == [("start", [], None, None)]
        # its first seconds, one at a time, then two at once; then a gap (no signal) caught up later
        for seconds in [range(5, 6), range(6, 7), range(7, 40), range(60, 62), range(62, 90)]:
            write(start, seconds)
            page.step()
            assert page.route() == track(OWNER)
        assert min(b - a for a, b in zip(sorted(page.rows), sorted(page.rows)[1:])) == 1.0
        write(start, range(40, 60))
        page.step()
        assert len(page.rows) == 85 and page.route() == track(OWNER)
        # seconds from before the first one: every other second's `s` moves
        write(start, range(5))
        page.step()
        assert sorted(page.rows) == [float(i) for i in range(90)] and page.route() == track(OWNER)
        # a second written again with other values, and one without a fix
        write(start, [50], speed_kph=11.0)
        write(start, [90], lat=None, lon=None, heading_deg=None)
        page.step()
        assert page.rows[50.0][3] == 11.0 and page.rows[90.0][LAT] is None and page.route() == track(OWNER)
        assert {len(r) for r in page.rows.values()} == {len(LIVE_COLUMNS)}
        assert page.rows[90.0][-2:] == [88.0, 50]  # the live columns: coolant, IMU samples


def test_only_what_changed_is_sent():
    owner_id, = sign_in("sub-owner")
    start = t0()
    recording("101")
    write(start, range(300))
    with Page(owner_id) as page:
        (name, data), = page.step()
        assert name == "start" and len(data["rows"]) == 300
        assert page.step() == []  # nothing new, nothing said
        write(start, [300])
        (name, data), = page.step()
        assert name == "update" and "columns" not in data and data["gone"] == []
        # the new second, the one whose g needed it, and the road level still settling near the end
        assert {299.0, 300.0} <= {r[S] for r in data["rows"]} <= {float(i) for i in range(290, 301)}
        assert 0 <= data["quiet_s"] < 5 and data["behind_s"] > 200


def test_a_row_committed_after_a_later_one_is_not_missed():
    """written_at is the write's time, not its commit's: a slow transaction shows up behind."""
    owner_id, = sign_in("sub-owner")
    start = t0()
    recording("101")
    write(start, range(10))
    with Page(owner_id) as page:
        page.step()
        write(start, [11])
        page.step()
        write(start, [10], written="now() - interval '4 seconds'")
        page.step()
        assert sorted(page.rows) == [float(i) for i in range(12)]


def test_a_silent_drive_says_so_again_after_the_heartbeat(monkeypatch):
    owner_id, = sign_in("sub-owner")
    recording("101")
    write(t0(), range(10), written="now() - interval '40 seconds'")
    with Page(owner_id) as page:
        page.step()
        assert page.said["quiet_s"] >= 40
        assert page.step() == []
        monkeypatch.setattr(live, "HEARTBEAT_S", 0.0)
        (name, data), = page.step()
        assert (name, data["rows"], data["gone"], "hits" in data) == ("update", [], [], False)
        assert data["quiet_s"] >= 40


def test_a_pothole_shows_up_as_a_hit():
    owner_id, = sign_in("sub-owner")
    start = t0()
    recording("101")
    smooth = [{"x": 0.0, "y": 0.0, "z": 0.8, "ms": 500}]
    write(start, range(60), accel_peaks=smooth)
    with Page(owner_id) as page:
        page.step()
        assert page.hits == []
        write(start, [60], accel_peaks=[{"x": 0.0, "y": 0.0, "z": 14.0, "ms": 250}])
        write(start, range(61, 70), accel_peaks=smooth)
        page.step()
        (hit,) = page.hits
        assert hit["s"] in (60.2, 60.3)  # 60.25
        assert hit["peak_g"] > 1 and abs(hit["lat"] - (9.996 + 0.0002 * 60)) < 0.0003 and hit["lon"] == 20.0


# ── someone else's drive ──

def shared_live(**body):
    """The owner's drive 101, still recording, shared with a friend who may watch; their ids."""
    owner_id, friend_id = sign_in("sub-owner", "sub-friend")
    recording("101", vehicle_id=car())
    made = share(source_session="101", grantee_ids=[friend_id], include_live=True, **body).json()
    return owner_id, friend_id, made[0]["id"]


def test_the_car_disappears_in_the_owners_zone_and_comes_back_on_the_other_side(monkeypatch):
    # the 200 m zone at (10, 20) hides 350 m round a point 100 m north of it
    monkeypatch.setattr("app.api.app_sharing.new_shift", lambda radius_m: {"shift_north_m": 100.0, "shift_east_m": 0.0})
    owner_id, friend_id, _ = shared_live()
    client.post("/api/app/zones", json=ZONE, headers=OWNER)
    start = t0()
    peak = [{"x": 0.0, "y": 0.0, "z": 14.0, "ms": 500}]
    with Page(owner_id) as own, Page(friend_id) as seen:
        for i in range(61):
            write(start, [i], **({"accel_peaks": peak} if i == 25 else {}))
            own.step()
            seen.step()
            lat = second(i)["lat"]
            inside = abs(lat - (10.0 + 100 / 111195.08)) * 111195.08 <= 350
            assert seen.said["withheld"] == inside and not own.said["withheld"]
            assert seen.route() == track(FRIEND) and own.route() == track(OWNER)
            if inside:  # nothing about the seconds in there at all
                assert float(i) not in seen.rows
        assert len(own.rows) == 61 and 0 < len(seen.rows) < 61
        assert [h["s"] for h in own.hits] == [25.5] and seen.hits == []


def test_through_zones_seconds_without_a_fix_are_left_out_and_the_car_with_them_once_they_last():
    _, friend_id, _ = shared_live()
    start = t0()
    write(start, range(40))
    write(start, [40], lat=None, lon=None, accel_peaks=[{"x": 0.0, "y": 0.0, "z": 14.0, "ms": 500}])
    with Page(friend_id) as seen:
        seen.step()
        assert 40.0 in seen.rows and not seen.said["withheld"]  # no zones: nothing to keep
        assert [(h["s"], h["lat"]) for h in seen.hits] == [(40.5, None)]
        # a zone the owner adds while someone watches, far from this route
        client.post("/api/app/zones", json={**ZONE, "lat": 50.0}, headers=OWNER)
        seen.step()
        assert 40.0 not in seen.rows and len(seen.rows) == 40 and seen.hits == []
        assert not seen.said["withheld"]  # a fix that skips a second doesn't take the car off the map
        write(start, range(41, 45), lat=None, lon=None)
        seen.step()
        assert not seen.said["withheld"]
        write(start, [45], lat=None, lon=None)
        seen.step()
        assert seen.said["withheld"]
        write(start, [46])
        seen.step()
        assert not seen.said["withheld"] and 46.0 in seen.rows
        # and one over the start of it
        client.post("/api/app/zones", json={**ZONE, "lat": 9.996}, headers=OWNER)
        seen.step()
        assert not seen.rows or min(seen.rows) > 10


def test_who_may_watch():
    _, _, share_id = shared_live()
    sign_in("sub-stranger")
    url = "/api/app/sessions/101/live"
    refused = client.get(url, headers=STRANGER)
    assert (refused.status_code, refused.json()) == (404, {"detail": "session not found"})
    assert client.get(url).status_code == 401
    client.put(f"/api/app/shares/{share_id}", json={"include_live": False, "ends_at": None}, headers=OWNER)
    assert client.get(url, headers=FRIEND).status_code == 404
    assert client.get("/api/app/sessions/404/live", headers=OWNER).status_code == 404


@pytest.mark.parametrize("how", ["removed", "live view switched off", "its end came", "drive deleted"])
def test_the_stream_ends_when_the_share_does(how):
    owner_id, friend_id, share_id = shared_live()
    write(t0(), range(10))
    with Page(friend_id) as seen, Page(owner_id) as own:
        seen.step()
        own.step()
        if how == "removed":
            client.delete(f"/api/app/shares/{share_id}", headers=OWNER)
        elif how == "live view switched off":
            client.put(f"/api/app/shares/{share_id}", json={"include_live": False, "ends_at": None}, headers=OWNER)
        elif how == "its end came":
            with engine.begin() as c:
                c.execute(text("UPDATE shares SET ends_at = now() - interval '1 second'"))
        else:
            with engine.begin() as c:
                c.execute(text("DELETE FROM sessions"))
        assert seen.step() == [("end", {"reason": "gone"})]
        own.step()
        assert own.ended == ("gone" if how == "drive deleted" else None)


def test_the_owner_sees_who_is_watching_and_nobody_else_does():
    owner_id, friend_id, _ = shared_live()

    def listed(headers):
        params = {"whose": "all", "recording": True}
        return [s["watching"] for s in client.get("/api/app/sessions", params=params, headers=headers).json()]

    with Page(owner_id) as own:
        own.step()
        assert own.said["watching"] == [] and listed(OWNER) == [[]]  # the owner isn't a watcher
        with Page(friend_id) as seen, Page(friend_id) as other_tab:
            seen.step()
            other_tab.step()
            own.step()
            assert own.said["watching"] == ["Friend Two"] and seen.said["watching"] == []
            assert listed(OWNER) == [["Friend Two"]] and listed(FRIEND) == [[]]
        (_, data), = own.step()  # told at once when they leave
        assert data["watching"] == [] and listed(OWNER) == [[]]


# ── the drive's end ──

def test_a_drive_that_ended_waits_for_its_last_seconds(monkeypatch):
    owner_id, = sign_in("sub-owner")
    start = t0()
    recording("101")
    write(start, range(20))
    with Page(owner_id) as page:
        page.step()
        end()
        page.step()
        assert page.ended is None  # the last seconds may still be on their way
        write(start, range(20, 23))
        page.step()
        assert page.ended is None and len(page.rows) == 23
        monkeypatch.setattr(live, "SETTLE_S", 0.0)  # quiet for long enough
        write(start, [23])
        events = page.step()
        assert [n for n, _ in events] == ["update", "end"]  # what came last goes out before the end
        assert page.ended == "over" and page.route() == track(OWNER) and len(page.rows) == 24


def test_rows_that_never_stop_do_not_hold_the_end_back(monkeypatch):
    owner_id, = sign_in("sub-owner")
    recording("101")
    write(t0(), range(5))
    end()
    monkeypatch.setattr(live, "SETTLE_MAX_S", 0.0)
    with Page(owner_id) as page:
        page.step()
        assert page.ended == "over"


@pytest.mark.parametrize("how", ["over long ago", "recorded nothing", "went silent without an end"])
def test_a_drive_that_is_not_recording_ends_at_once_with_all_of_it(how):
    owner_id, = sign_in("sub-owner")
    recording("101", heard="now() - interval '40 minutes'", started="now() - interval '50 minutes'")
    if how != "recorded nothing":
        write(t0(), range(10), written="now() - interval '40 minutes'")
    if how != "went silent without an end":
        end(ago="40 minutes")
    with Page(owner_id) as page:
        assert [n for n, _ in page.step()] == ["start", "end"]
        assert page.ended == "over" and len(page.rows) == (0 if how == "recorded nothing" else 10)


def test_the_view_ends_with_the_sign_in():
    owner_id, = sign_in("sub-owner")
    recording("101")
    with Page(owner_id, until=datetime.now(UTC) - timedelta(seconds=1)) as page:
        assert page.step() == [("end", {"reason": "renew"})]


def test_a_new_road_scale_applies_to_a_drive_being_watched():
    owner_id, = sign_in("sub-owner")
    vid = car()
    recording("101", vehicle_id=vid)
    write(t0(), range(60))
    with Page(owner_id) as page:
        page.step()
        client.post(f"/api/app/vehicles/{vid}/road-scales", json={"valid_from": "2026-01-01T00:00:00Z", "scale": 3.0}, headers=OWNER)
        page.step()
        assert page.route() == track(OWNER) and page.rows[30.0][LIVE_COLUMNS.index("road")] == 5


def test_a_very_long_drive_rests_between_updates(monkeypatch):
    """Working out takes time that grows with the drive: rows wait for the rest to be over."""
    owner_id, = sign_in("sub-owner")
    start = t0()
    recording("101")
    write(start, range(5))
    with Page(owner_id) as page:
        page.step()
        monkeypatch.setattr(live, "REST", 10_000)
        page.view._feed._cost_s = 1.0
        write(start, [5])
        assert page.step() == []
        monkeypatch.setattr(live, "REST", 0)
        page.step()
        assert len(page.rows) == 6


def test_the_list_of_drives_being_recorded():
    _, _, share_id = shared_live()
    drive("99")
    recording("100", heard="now() - interval '40 minutes'", started="now() - interval '50 minutes'")

    def listed(headers, whose="all"):
        params = {"whose": whose, "recording": True}
        return [(s["source_session"], s["state"]) for s in client.get("/api/app/sessions", params=params, headers=headers).json()]

    assert listed(OWNER) == [("101", "open")] and listed(FRIEND) == [("101", "open")] and listed(FRIEND, "mine") == []
    heard = client.get("/api/app/sessions/101", headers=FRIEND).json()["last_heard_at"]
    assert abs((datetime.now(UTC) - datetime.fromisoformat(heard)).total_seconds()) < 60
    client.put(f"/api/app/shares/{share_id}", json={"include_live": False, "ends_at": None}, headers=OWNER)
    assert listed(FRIEND) == []


# ── the stream itself, from a running server ──

@pytest.fixture
def server(monkeypatch):
    monkeypatch.setattr(live, "TICK_S", 0.05)
    s = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=0, log_level="warning", timeout_graceful_shutdown=2))
    thread = threading.Thread(target=s.run)
    thread.start()
    while not s.started:
        time.sleep(0.02)
    yield f"http://127.0.0.1:{s.servers[0].sockets[0].getsockname()[1]}/api/app"
    s.should_exit = True
    thread.join(10)
    assert not thread.is_alive()


def events_of(response):
    for block in response.iter_lines(chunk_size=1, decode_unicode=True, delimiter="\n\n"):
        if block:
            yield parse(block)[0]


def until_true(check, within_s=5.0):
    deadline = time.monotonic() + within_s
    while not check():
        assert time.monotonic() < deadline, "it never came"
        time.sleep(0.02)


def test_the_stream_from_the_first_second_to_the_end(server, monkeypatch):
    sign_in("sub-owner")
    start = t0()
    recording("101")
    write(start, range(3))
    monkeypatch.setattr(live, "SETTLE_S", 0.3)
    with requests.get(f"{server}/sessions/101/live", headers=OWNER, stream=True, timeout=10) as r:
        assert r.status_code == 200 and r.headers["content-type"].startswith("text/event-stream")
        assert (r.headers["cache-control"], r.headers["x-accel-buffering"]) == ("no-store", "no")
        got = events_of(r)
        name, data = next(got)
        assert name == "start" and len(data["rows"]) == 3
        write(start, [3])  # arrives while the stream is open
        name, data = next(got)
        assert name == "update" and data["rows"][-1][S] == 3.0
        end()
        assert next(got) == ("end", {"reason": "over"}) and list(got) == []
    until_true(lambda: not live._feeds)


def test_a_viewer_who_leaves_is_no_longer_watching_and_holds_no_database_connection(server):
    shared_live()
    write(t0(), range(3))
    pages = [requests.get(f"{server}/sessions/101/live", headers=FRIEND, stream=True, timeout=10) for _ in range(20)]
    for p in pages:
        assert next(events_of(p))[0] == "start"
    assert live.watching("101", "phone") == ["Friend Two"]
    assert engine.pool.checkedout() <= 5  # 20 streams open, and the rest of the API still has its connections
    assert client.get("/api/app/me", headers=OWNER).status_code == 200
    for p in pages:
        p.close()
    until_true(lambda: not live._feeds)
    assert live.watching("101", "phone") == []


def test_a_stream_whose_database_goes_away_stops_and_the_next_one_works(server, monkeypatch):
    sign_in("sub-owner")
    recording("101")
    write(t0(), range(3))

    def away(*_a, **_k):
        raise psycopg2.OperationalError("the server is away")

    with requests.get(f"{server}/sessions/101/live", headers=OWNER, stream=True, timeout=10) as r:
        got = events_of(r)
        assert next(got)[0] == "start"
        with monkeypatch.context() as m:
            m.setattr(live, "fetch_rows", away)
            assert [n for n, _ in got] == []  # it just stops: no "end", so the page connects again
    until_true(lambda: not live._feeds)
    with requests.get(f"{server}/sessions/101/live", headers=OWNER, stream=True, timeout=10) as r:
        assert next(events_of(r))[0] == "start"
    until_true(lambda: not live._feeds)


def test_a_query_that_hangs_ends_the_stream_instead_of_holding_a_thread(monkeypatch):
    owner_id, = sign_in("sub-owner")
    recording("101")
    write(t0(), range(3))
    monkeypatch.setattr(live, "QUERY_MAX_S", 0.3)
    with engine.connect() as other, Page(owner_id) as page:
        other.execute(text("LOCK TABLE telemetry.vehicle_state IN ACCESS EXCLUSIVE MODE"))
        started = time.monotonic()
        with pytest.raises(psycopg2.errors.QueryCanceled):
            page.step()
        assert time.monotonic() - started < 3
        other.rollback()
        page.step()  # the next look works
        assert len(page.rows) == 3


def test_a_viewer_does_not_wait_for_ever_behind_another_ones_look(monkeypatch):
    owner_id, = sign_in("sub-owner")
    recording("101")
    write(t0(), range(3))
    monkeypatch.setattr(live, "QUERY_MAX_S", 0.2)
    with Page(owner_id) as stuck, Page(owner_id) as page:
        stuck.step()
        with stuck.view._feed._lock, pytest.raises(TimeoutError):
            page.step()
        page.step()
        assert len(page.rows) == 3


def test_a_sign_in_that_runs_out_ends_the_stream(server):
    sign_in("sub-owner")
    recording("101")
    with requests.get(f"{server}/sessions/101/live", headers=bearer("sub-owner", lasts_s=2), stream=True, timeout=10) as r:
        assert [(n, d.get("reason")) for n, d in events_of(r)] == [("start", None), ("end", "renew")]
