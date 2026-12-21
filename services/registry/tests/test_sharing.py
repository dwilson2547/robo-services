"""Sharing drives and cars, and privacy zones (docs/plans/2026-12-20-canstream-web.md, step 3):
who may read a drive, what someone who isn't its owner sees, and the share and zone routes.
Needs a Postgres at the registry schema, as tests/test_app_api.py does."""

import os
import time
from itertools import pairwise
from types import SimpleNamespace

import pytest

URL = os.environ.get("TEST_DATABASE_URL")
pytestmark = pytest.mark.skipif(not URL or os.environ.get("DATABASE_URL") != URL,
                                reason="needs TEST_DATABASE_URL (and DATABASE_URL set to it)")

if URL and os.environ.get("DATABASE_URL") == URL:
    import jwt
    from cryptography.hazmat.primitives.asymmetric import rsa
    from fastapi.testclient import TestClient
    from sqlalchemy import text

    from app import auth
    from app.config import settings
    from app.db import engine
    from app.main import app
    from app.services import sharing
    from app.services.sharing import (
        ZONE_GAP_S,
        hidden_area,
        new_shift,
        slack_m,
        trim_metrics,
        trim_track,
    )
    from app.services.tracks import distance_km

    KEY = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    client = TestClient(app)

# who signs in as whom: authentik's userinfo for each sub
PEOPLE = {
    "sub-owner": {"name": "Owner One", "email": "owner@example.com"},
    "sub-friend": {"name": "Friend Two", "email": "friend@example.com"},
    "sub-stranger": {"name": "Stranger Three", "email": "stranger@example.com"},
    "sub-noemail": {"name": "Quiet Four"},
}


@pytest.fixture(autouse=True)
def setup(monkeypatch):
    monkeypatch.setattr(auth, "_jwks", SimpleNamespace(get_signing_key_from_jwt=lambda t: SimpleNamespace(key=KEY.public_key())))
    monkeypatch.setattr(auth, "fetch_userinfo", lambda token: dict(PEOPLE[jwt.decode(token, options={"verify_signature": False})["sub"]]))
    with engine.begin() as c:
        c.execute(text("TRUNCATE sessions, vehicles, dbcs, tracks, devices, users RESTART IDENTITY CASCADE"))


def bearer(sub):
    now = int(time.time())
    claims = {"iss": settings.authentik_issuer, "aud": settings.authentik_audience, "sub": sub, "iat": now, "exp": now + 600}
    return {"Authorization": "Bearer " + jwt.encode(claims, KEY, algorithm="RS256")}


OWNER, FRIEND, STRANGER = bearer("sub-owner"), bearer("sub-friend"), bearer("sub-stranger")


def sign_in(*subs):
    """Each person's first call, which makes their registry user; returns their ids."""
    return [client.get("/api/app/me", headers=bearer(s)).json()["id"] for s in subs]


def drive(source_session, sub="sub-owner", vehicle_id=None, started="2026-12-01 10:00+00"):
    with engine.begin() as c:
        c.execute(text("INSERT INTO sessions (source_session, device_id, user_sub, vehicle_id, started_at, ended_at)"
                       " VALUES (:s, 'phone', :u, :v, :t, :t)"), {"s": source_session, "u": sub, "v": vehicle_id, "t": started})
        return c.execute(text("SELECT id FROM sessions WHERE source_session = :s"), {"s": source_session}).scalar()


def recording(source_session, heard="now()", started="now() - interval '10 minutes'", sub="sub-owner", vehicle_id=None):
    """A drive with no end yet, last heard from at `heard` (SQL)."""
    drive(source_session, sub=sub, vehicle_id=vehicle_id)
    with engine.begin() as c:
        c.execute(text(f"UPDATE sessions SET ended_at = NULL, started_at = {started}, last_frame_received_at = {heard}"
                       " WHERE source_session = :s"), {"s": source_session})


def car(headers=OWNER, name="Car"):
    return client.post("/api/app/vehicles", json={"name": name}, headers=headers).json()["id"]


def share(headers=OWNER, **body):
    return client.post("/api/app/shares", json=body, headers=headers)


def can_read(source_session, headers):
    """Whether the caller may see the drive: the drive and its summary answer alike (a
    summary not computed yet is a 404 of its own)."""
    seen = [client.get(f"/api/app/sessions/{source_session}{tail}", headers=headers) for tail in ("", "/summary")]
    refused = [r.status_code == 404 and r.json() == {"detail": "session not found"} for r in seen]
    assert refused[0] == refused[1], [r.json() for r in seen]
    return not refused[0]


def summarise(session_pk, metrics):
    with engine.begin() as c:
        c.execute(text("INSERT INTO session_summaries (session_pk, version, frames_used, frames_received, metrics)"
                       " VALUES (:pk, 9, 1, 1, CAST(:m AS jsonb))"), {"pk": session_pk, "m": __import__("json").dumps(metrics)})


# ── who may read a drive ──

def test_a_shared_drive_is_readable_by_the_person_only_while_the_share_is_active():
    owner_id, friend_id, _ = sign_in("sub-owner", "sub-friend", "sub-stranger")
    summarise(drive("101"), {"distance_km": {"gps": 3.0}})
    drive("102")
    assert can_read("101", OWNER) and not can_read("101", FRIEND) and not can_read("101", STRANGER)

    made = share(source_session="101", grantee_ids=[friend_id])
    assert made.status_code == 201
    assert can_read("101", FRIEND) and not can_read("101", STRANGER)
    assert not can_read("102", FRIEND)  # only the drive shared

    seen = client.get("/api/app/sessions/101", headers=FRIEND).json()
    assert seen["owner"] == {"id": owner_id, "name": "Owner One", "email": "owner@example.com"}
    assert seen["shared_with"] == []
    mine = client.get("/api/app/sessions/101", headers=OWNER).json()
    assert mine["owner"] is None
    assert [p["name"] for p in mine["shared_with"]] == ["Friend Two"]

    share_id = made.json()[0]["id"]
    assert client.delete(f"/api/app/shares/{share_id}", headers=OWNER).status_code == 204
    assert not can_read("101", FRIEND)
    assert client.get("/api/app/sessions/101", headers=OWNER).json()["shared_with"] == []


def test_an_ended_share_gives_nothing_and_the_owner_still_sees_it_until_removed():
    _, friend_id = sign_in("sub-owner", "sub-friend")
    drive("101")
    share_id = share(source_session="101", grantee_ids=[friend_id], ends_at="2030-01-01T00:00:00Z").json()[0]["id"]
    assert can_read("101", FRIEND)
    with engine.begin() as c:  # the API refuses an end in the past; time moves on instead
        c.execute(text("UPDATE shares SET ends_at = now() - interval '1 minute' WHERE id = :i"), {"i": share_id})
    assert not can_read("101", FRIEND)
    assert client.get("/api/app/shares", headers=FRIEND).json()["with_me"] == []
    by_me = client.get("/api/app/shares", headers=OWNER).json()["by_me"]
    assert [(s["id"], s["active"]) for s in by_me] == [(share_id, False)]

    # sharing it again replaces the ended share; a new end brings one back
    again = share(source_session="101", grantee_ids=[friend_id])
    assert again.status_code == 201 and can_read("101", FRIEND)
    assert [s["id"] for s in client.get("/api/app/shares", headers=OWNER).json()["by_me"]] == [again.json()[0]["id"]]


def test_a_car_share_covers_its_drives_past_and_new_but_only_the_owners():
    _, friend_id, _ = sign_in("sub-owner", "sub-friend", "sub-stranger")
    car_id, other_car = car(), car(name="Other car")
    drive("101", vehicle_id=car_id)
    drive("103", vehicle_id=other_car)
    assert share(vehicle_id=car_id, grantee_ids=[friend_id]).status_code == 201
    drive("102", vehicle_id=car_id, started="2026-12-05 10:00+00")  # recorded after the share
    # a drive someone else recorded naming the owner's car id: not the owner's, so not shared
    drive("104", sub="sub-stranger", vehicle_id=car_id)
    assert can_read("101", FRIEND) and can_read("102", FRIEND)
    assert not can_read("103", FRIEND) and not can_read("104", FRIEND)

    listed = client.get("/api/app/sessions", params={"whose": "shared"}, headers=FRIEND).json()
    assert [s["source_session"] for s in listed] == ["102", "101"]
    assert {s["owner"]["name"] for s in listed} == {"Owner One"}
    # the phone's list (no `whose`) stays the caller's own
    assert client.get("/api/app/sessions", headers=FRIEND).json() == []
    owner_list = client.get("/api/app/sessions", headers=OWNER).json()
    assert {s["source_session"]: [p["name"] for p in s["shared_with"]] for s in owner_list} == {
        "102": ["Friend Two"], "101": ["Friend Two"], "103": []}

    # deleting the car ends its share; its drives stay the owner's
    assert client.delete(f"/api/app/vehicles/{car_id}", headers=OWNER).status_code == 204
    assert not can_read("101", FRIEND) and can_read("101", OWNER)


def test_a_drive_still_recording_is_readable_only_with_live_view(monkeypatch):
    _, friend_id = sign_in("sub-owner", "sub-friend")
    monkeypatch.setattr(settings, "timescale_database_url", URL)
    car_id = car()
    share_id = share(vehicle_id=car_id, grantee_ids=[friend_id]).json()[0]["id"]
    recording("101", vehicle_id=car_id)
    _route([(10.0, 20.0), (10.001, 20.0)])

    def seen():
        return [s["source_session"] for s in client.get("/api/app/sessions", params={"whose": "all"}, headers=FRIEND).json()]

    assert not can_read("101", FRIEND) and seen() == []
    assert client.get("/api/app/sessions/101/track", headers=FRIEND).status_code == 404
    assert can_read("101", OWNER)

    client.put(f"/api/app/shares/{share_id}", json={"include_live": True}, headers=OWNER)
    assert can_read("101", FRIEND) and seen() == ["101"]
    assert len(client.get("/api/app/sessions/101/track", headers=FRIEND).json()["rows"]) == 2

    client.put(f"/api/app/shares/{share_id}", json={"include_live": False}, headers=OWNER)
    assert not can_read("101", FRIEND)  # live view taken away in the middle of the drive
    with engine.begin() as c:
        c.execute(text("UPDATE sessions SET ended_at = now()"))
    assert can_read("101", FRIEND) and seen() == ["101"]


def test_a_shared_drive_that_is_still_recording_is_listed_as_waiting():
    _, friend_id = sign_in("sub-owner", "sub-friend")
    recording("101")
    share_id = share(source_session="101", grantee_ids=[friend_id]).json()[0]["id"]

    def waiting():
        return [[s["waiting"] for s in client.get("/api/app/shares", headers=h).json()[k]]
                for h, k in ((OWNER, "by_me"), (FRIEND, "with_me"))]

    assert waiting() == [[True], [True]]
    client.put(f"/api/app/shares/{share_id}", json={"include_live": True}, headers=OWNER)
    assert waiting() == [[False], [False]] and can_read("101", FRIEND)


@pytest.mark.parametrize(("heard", "started", "still"), [
    ("now()", "now() - interval '2 hours'", True),
    ("now() - interval '29 minutes'", "now() - interval '2 hours'", True),
    ("now() - interval '31 minutes'", "now() - interval '2 hours'", False),  # the end never came
    ("NULL", "now() - interval '1 minute'", True),  # started, no frame yet
    ("now()", "NULL", True),  # frames, but the start never arrived
    ("NULL", "NULL", False),
])
def test_the_sharing_rule_and_the_drives_state_agree_on_still_recording(heard, started, still):
    _, friend_id = sign_in("sub-owner", "sub-friend")
    recording("101", heard=heard, started=started)
    share(source_session="101", grantee_ids=[friend_id])
    assert client.get("/api/app/sessions/101", headers=OWNER).json()["state"] == ("open" if still else "unterminated")
    assert can_read("101", FRIEND) is not still


def test_whose_all_mixes_both_newest_first_and_the_car_filter_applies_to_shared_drives():
    _, friend_id = sign_in("sub-owner", "sub-friend")
    car_id = car()
    drive("101", vehicle_id=car_id, started="2026-12-01 10:00+00")
    drive("201", sub="sub-friend", started="2026-12-02 10:00+00")
    share(vehicle_id=car_id, grantee_ids=[friend_id])
    both = client.get("/api/app/sessions", params={"whose": "all"}, headers=FRIEND).json()
    assert [(s["source_session"], s["owner"] and s["owner"]["name"]) for s in both] == [("201", None), ("101", "Owner One")]
    by_car = client.get("/api/app/sessions", params={"whose": "all", "vehicle_id": car_id}, headers=FRIEND).json()
    assert [s["source_session"] for s in by_car] == ["101"]
    assert client.get("/api/app/sessions", params={"whose": "everyone"}, headers=FRIEND).status_code == 422


def test_the_person_can_read_but_not_change_delete_or_reshare():
    _, friend_id, stranger_id = sign_in("sub-owner", "sub-friend", "sub-stranger")
    drive("101")
    share_id = share(source_session="101", grantee_ids=[friend_id]).json()[0]["id"]
    assert client.delete("/api/app/sessions/101", headers=FRIEND).status_code == 404
    assert share(FRIEND, source_session="101", grantee_ids=[stranger_id]).status_code == 404
    assert client.put(f"/api/app/shares/{share_id}", json={"include_live": True}, headers=FRIEND).status_code == 404
    assert client.delete(f"/api/app/shares/{share_id}", headers=FRIEND).status_code == 404
    assert client.get("/api/app/sessions/101/frames", headers=FRIEND).status_code == 404
    assert can_read("101", OWNER) and can_read("101", FRIEND)


def test_hiding_a_share_takes_it_off_the_persons_list_but_keeps_the_link_working():
    _, friend_id = sign_in("sub-owner", "sub-friend")
    drive("101")
    share_id = share(source_session="101", grantee_ids=[friend_id]).json()[0]["id"]
    hidden = client.put(f"/api/app/shares/{share_id}/hidden", json={"hidden": True}, headers=FRIEND)
    assert hidden.status_code == 200 and hidden.json()["hidden"] is True
    assert client.get("/api/app/sessions", params={"whose": "shared"}, headers=FRIEND).json() == []
    assert can_read("101", FRIEND)
    assert [s["hidden"] for s in client.get("/api/app/shares", headers=FRIEND).json()["with_me"]] == [True]
    # only the person hides it
    assert client.put(f"/api/app/shares/{share_id}/hidden", json={"hidden": True}, headers=OWNER).status_code == 404
    client.put(f"/api/app/shares/{share_id}/hidden", json={"hidden": False}, headers=FRIEND)
    assert len(client.get("/api/app/sessions", params={"whose": "shared"}, headers=FRIEND).json()) == 1


# ── failure cases ──

def test_a_stranger_guessing_ids_learns_nothing():
    sign_in("sub-owner", "sub-stranger")
    drive("101")
    for path in ("/api/app/sessions/101", "/api/app/sessions/101/summary", "/api/app/sessions/101/track",
                 "/api/app/sessions/999", "/api/app/sessions/999/summary"):
        response = client.get(path, headers=STRANGER)
        assert (response.status_code, response.json()) == (404, {"detail": "session not found"}), path


def test_sharing_what_you_dont_own_or_with_someone_unknown_is_refused():
    owner_id, friend_id, stranger_id = sign_in("sub-owner", "sub-friend", "sub-stranger")
    drive("101")
    drive("201", sub="sub-stranger")
    strangers_car = car(STRANGER)
    with engine.begin() as c:  # a user an admin made, who has never signed in
        never = c.execute(text("INSERT INTO users (name, email) VALUES ('Never Signed', 'never@example.com') RETURNING id")).scalar()

    assert share(source_session="201", grantee_ids=[friend_id]).status_code == 404
    assert share(vehicle_id=strangers_car, grantee_ids=[friend_id]).status_code == 404
    for who in ([9999], [never], [owner_id], [friend_id, 9999]):
        refused = share(source_session="101", grantee_ids=who)
        assert refused.status_code == 422, who
        assert refused.json()["detail"][0]["loc"] == ["body", "grantee_ids"]
    past = share(source_session="101", grantee_ids=[friend_id], ends_at="2020-01-01T00:00:00Z")
    assert past.status_code == 422 and past.json()["detail"][0]["loc"] == ["body", "ends_at"]
    assert share(grantee_ids=[friend_id]).status_code == 422  # neither a drive nor a car
    assert share(source_session="101", vehicle_id=strangers_car, grantee_ids=[friend_id]).status_code == 422
    assert client.get("/api/app/shares", headers=OWNER).json()["by_me"] == []  # nothing half-made

    assert share(source_session="101", grantee_ids=[friend_id]).status_code == 201
    again = share(source_session="101", grantee_ids=[stranger_id, friend_id])
    assert (again.status_code, again.json()["detail"]) == (409, "Friend Two already has access")
    assert not can_read("101", STRANGER)  # the refused call shared with no one


def test_changing_a_share_sets_its_live_view_and_end():
    _, friend_id = sign_in("sub-owner", "sub-friend")
    drive("101")
    share_id = share(source_session="101", grantee_ids=[friend_id]).json()[0]["id"]
    changed = client.put(f"/api/app/shares/{share_id}", json={"include_live": True, "ends_at": "2030-01-01T00:00:00"},
                         headers=OWNER)
    assert changed.status_code == 200
    assert (changed.json()["include_live"], changed.json()["ends_at"]) == (True, "2030-01-01T00:00:00Z")
    refused = client.put(f"/api/app/shares/{share_id}", json={"include_live": True, "ends_at": "2020-01-01T00:00:00Z"},
                         headers=OWNER)
    assert refused.status_code == 422
    assert client.put("/api/app/shares/999", json={"include_live": True}, headers=OWNER).status_code == 404


# ── signing in ──

def test_shares_and_zones_survive_the_merge_of_a_sign_in_with_its_older_user(monkeypatch):
    """A first sign-in without an email makes a placeholder user. Once authentik shares the
    email, it is merged into the user an admin made with it, along with all it has."""
    _, friend_id, quiet_id = sign_in("sub-owner", "sub-friend", "sub-noemail")
    quiet = bearer("sub-noemail")
    drive("101")
    drive("102")
    drive("201", sub="sub-noemail")
    client.post("/api/app/zones", json=ZONE, headers=quiet)
    quiet_car = car(quiet)
    share(quiet, vehicle_id=quiet_car, grantee_ids=[friend_id])
    share(quiet, source_session="201", grantee_ids=[friend_id])
    share(source_session="101", grantee_ids=[quiet_id])
    with engine.begin() as c:
        older = c.execute(text("INSERT INTO users (name, email) VALUES ('Quiet Four', 'quiet@example.com') RETURNING id")).scalar()
        c.execute(text("INSERT INTO devices (device_id, display_name, source, user_id) VALUES ('p1', 'p1', 'app', :u)"), {"u": quiet_id})
        # what the older user could still have from an earlier sign-in: the same drive shared with
        # them, and shares between the two; and one the owner removed from the placeholder
        for who, whom, what, revoked in ((1, older, "101", False), (quiet_id, older, "201", False),
                                         (older, quiet_id, "102", False), (1, quiet_id, "101", True)):
            c.execute(text("INSERT INTO shares (owner_id, grantee_id, session_pk, revoked_at)"
                           " SELECT :who, :whom, id, CASE WHEN :revoked THEN now() END FROM sessions WHERE source_session = :what"),
                      {"who": who, "whom": whom, "what": what, "revoked": revoked})

    monkeypatch.setitem(PEOPLE, "sub-noemail", {"name": "Quiet Four", "email": "quiet@example.com"})
    assert client.get("/api/app/me", headers=quiet).json()["id"] == older
    assert [z["name"] for z in client.get("/api/app/zones", headers=quiet).json()] == ["Home"]
    assert [v["id"] for v in client.get("/api/app/vehicles", headers=quiet).json()] == [quiet_car]
    assert [d["device_id"] for d in client.get("/api/app/devices", headers=quiet).json()] == ["p1"]
    mine = client.get("/api/app/shares", headers=quiet).json()
    assert sorted((s["kind"], s["grantee"]["id"]) for s in mine["by_me"]) == [("car", friend_id), ("drive", friend_id)]
    assert [s["source_session"] for s in mine["with_me"]] == ["101"]
    assert can_read("201", FRIEND) and can_read("101", quiet)
    with engine.connect() as c:
        assert c.execute(text("SELECT count(*) FROM shares WHERE owner_id = grantee_id OR :u IN (owner_id, grantee_id)"),
                         {"u": quiet_id}).scalar() == 0


# ── people ──

def test_people_search_finds_signed_in_people_by_name_or_real_email_never_yourself():
    sign_in("sub-owner", "sub-friend", "sub-stranger", "sub-noemail")
    with engine.begin() as c:
        c.execute(text("INSERT INTO users (name, email) VALUES ('Friend Never', 'friend.never@example.com')"))

    def find(q, headers=OWNER):
        return [(p["name"], p["email"]) for p in client.get("/api/app/people", params={"q": q}, headers=headers).json()]

    assert find("friend") == [("Friend Two", "friend@example.com")]  # not the one who never signed in
    assert find("STRANGER@") == [("Stranger Three", "stranger@example.com")]
    assert find("quiet") == [("Quiet Four", None)]  # authentik shared no email: none shown
    assert find("phone-gateway") == []  # nor matched by its placeholder
    assert find("owner") == []  # never the caller
    assert find("o") == []  # too short to list everyone
    assert find("%") == [] and find("__") == []  # wildcards are plain characters


# ── privacy zones ──

ZONE = {"name": "Home", "lat": 10.0, "lon": 20.0, "radius_m": 200}


def test_zones_belong_to_their_owner_and_are_checked():
    sign_in("sub-owner", "sub-friend")
    made = client.post("/api/app/zones", json=ZONE, headers=OWNER)
    assert made.status_code == 201
    zone_id = made.json()["id"]
    assert [z["name"] for z in client.get("/api/app/zones", headers=OWNER).json()] == ["Home"]
    assert client.get("/api/app/zones", headers=FRIEND).json() == []
    moved = client.put(f"/api/app/zones/{zone_id}", json={**ZONE, "name": " Work ", "radius_m": 400}, headers=OWNER).json()
    assert (moved["name"], moved["radius_m"]) == ("Work", 400)
    assert client.put(f"/api/app/zones/{zone_id}", json=ZONE, headers=FRIEND).status_code == 404
    assert client.delete(f"/api/app/zones/{zone_id}", headers=FRIEND).status_code == 404
    for bad in ({"radius_m": 50}, {"radius_m": 5000}, {"name": "  "}, {"lat": 91}):
        refused = client.post("/api/app/zones", json={**ZONE, **bad}, headers=OWNER)
        assert refused.status_code == 422, bad
        assert refused.json()["detail"][0]["loc"][-1] == next(iter(bad))
    assert client.delete(f"/api/app/zones/{zone_id}", headers=OWNER).status_code == 204
    assert client.get("/api/app/zones", headers=OWNER).json() == []


def _route(points):
    """vehicle_state rows for drive 101, one a second, along `points` [(lat, lon)]."""
    with engine.begin() as c:
        c.execute(text("CREATE SCHEMA IF NOT EXISTS telemetry; DROP TABLE IF EXISTS telemetry.vehicle_state;"
                       " CREATE TABLE telemetry.vehicle_state (t timestamptz, source_session text, device_id text,"
                       " lat float, lon float, speed_kph float, gps_speed_kph float, rpm float, throttle_pct float,"
                       " brake_on bool, gear float, prndl text, brake_kpa float, heading_deg float, gyro_mean jsonb,"
                       " imu_samples int, imu_up jsonb, accel_cov jsonb, accel_peaks jsonb)"))
        for i, (lat, lon) in enumerate(points):
            c.execute(text("INSERT INTO telemetry.vehicle_state (t, source_session, device_id, lat, lon, speed_kph)"
                           " VALUES (timestamptz '2026-12-01 10:00+00' + make_interval(secs => :i), '101', 'phone', :lat, :lon, 50)"),
                      {"i": i, "lat": lat, "lon": lon})


def zone_of(lat=10.0, lon=20.0, radius_m=200.0, north=0.0, east=0.0):
    return SimpleNamespace(lat=lat, lon=lon, radius_m=radius_m, shift_north_m=north, shift_east_m=east)


@pytest.mark.parametrize("lat", [0.0, 45.0, -80.0])
@pytest.mark.parametrize("radius_m", [100, 300, 2000])
def test_the_hidden_area_covers_the_whole_circle_and_is_not_centred_on_the_pin(lat, radius_m):
    off = []
    for _ in range(200):
        shift = new_shift(radius_m)
        area = hidden_area(zone_of(lat=lat, radius_m=radius_m, north=shift["shift_north_m"], east=shift["shift_east_m"]))
        away = distance_km((lat, 20.0), (area.lat, area.lon)) * 1000
        assert away + radius_m <= area.radius_m + 1  # the drawn circle lies inside it (to the metre)
        assert area.holds(lat, 20.0)
        off.append(away)
    assert area.radius_m == radius_m + slack_m(radius_m)
    # spread over the whole slack, evenly by area: half of them beyond 0.71 of it
    assert max(off) > 0.9 * slack_m(radius_m)
    assert 60 < sum(a > 0.7071 * slack_m(radius_m) for a in off) < 140
    assert slack_m(radius_m) == {100: 150, 300: 150, 2000: 1000}[radius_m]


def test_a_zone_keeps_its_shift_when_moved_and_gets_a_new_one_with_a_new_size():
    sign_in("sub-owner")
    made = client.post("/api/app/zones", json=ZONE, headers=OWNER).json()
    assert not any(k.startswith("shift") for k in made)

    def shift():
        with engine.connect() as c:
            return tuple(c.execute(text("SELECT shift_north_m, shift_east_m FROM privacy_zones")).one())

    first = shift()
    assert first != (0.0, 0.0)
    client.put(f"/api/app/zones/{made['id']}", json={**ZONE, "lat": 10.01, "name": "Moved"}, headers=OWNER)
    assert shift() == first
    client.put(f"/api/app/zones/{made['id']}", json={**ZONE, "radius_m": 1000}, headers=OWNER)
    assert shift() != first


def test_the_owners_zones_trim_what_others_see_and_never_the_owner(monkeypatch):
    _, friend_id = sign_in("sub-owner", "sub-friend")
    monkeypatch.setattr(settings, "timescale_database_url", URL)
    # the 200 m zone at (10, 20) hides 350 m round a point 100 m north of it
    monkeypatch.setattr(sharing, "new_shift", lambda radius_m: {"shift_north_m": 100.0, "shift_east_m": 0.0})
    monkeypatch.setattr("app.api.app_sharing.new_shift", sharing.new_shift)
    # north along lon 20 through it: 0.0002° (~22 m) a second
    _route([(9.996 + 0.0002 * i, 20.0) for i in range(61)])
    pk = drive("101")
    metrics = {"distance_km": {"gps": 0.9}, "duration_s": 40,
               "corners": [{"lat": 10.0, "lon": 20.0005, "peak_lat_g": 0.3}, {"lat": 9.996, "lon": 20.0, "peak_lat_g": 0.2}],
               "braking_events": [{"lat": 10.001, "lon": 20.0, "peak_lon_g": 0.4}],
               "road": {"rated_km": 0.9, "hits": [{"lat": 10.0, "lon": 20.0, "peak_g": 1.1, "s": 20}],
                        "roughest_500m": {"lat": 10.0005, "lon": 20.0, "start_s": 15, "end_s": 25}}}
    summarise(pk, metrics)
    client.post("/api/app/zones", json=ZONE, headers=OWNER)
    share(source_session="101", grantee_ids=[friend_id])

    own = client.get("/api/app/sessions/101/track", headers=OWNER).json()["rows"]
    seen = client.get("/api/app/sessions/101/track", headers=FRIEND).json()["rows"]
    assert len(own) == 61
    inside = [r[0] for r in own if distance_km((r[1], r[2]), (10.0 + 100 / 111195.08, 20.0)) * 1000 <= 350]
    drawn = [r[0] for r in own if distance_km((r[1], r[2]), (10.0, 20.0)) * 1000 <= 200]
    assert set(drawn) < set(inside)
    # exactly the points in the hidden area go: the cut is long enough that every client breaks the line there
    assert [r[0] for r in seen] == [r[0] for r in own if r[0] < min(inside) or r[0] > max(inside)]
    assert [b[0] - a[0] for a, b in pairwise(seen) if b[0] - a[0] > 1] == [len(inside) + 1.0]

    trimmed = client.get("/api/app/sessions/101/summary", headers=FRIEND).json()["metrics"]
    assert [c["peak_lat_g"] for c in trimmed["corners"]] == [0.2]
    assert trimmed["braking_events"] == [] and trimmed["road"]["hits"] == []
    assert trimmed["road"]["roughest_500m"] is None
    assert (trimmed["distance_km"], trimmed["duration_s"], trimmed["road"]["rated_km"]) == ({"gps": 0.9}, 40, 0.9)
    assert client.get("/api/app/sessions/101/summary", headers=OWNER).json()["metrics"] == metrics

    # a zone change applies at once, past drives included
    zone_id = client.get("/api/app/zones", headers=OWNER).json()[0]["id"]
    client.delete(f"/api/app/zones/{zone_id}", headers=OWNER)
    assert len(client.get("/api/app/sessions/101/track", headers=FRIEND).json()["rows"]) == 61


def test_a_short_cut_is_widened_until_every_client_breaks_the_line(monkeypatch):
    monkeypatch.setattr(sharing, "MIN_SLACK_M", 0.0)  # a 20 m zone then hides 30 m, small enough to follow by hand
    zone = zone_of(radius_m=20)
    cols = ["s", "lat", "lon"]
    # 22 m a second through a 30 m zone: three points inside, a 4 s gap if only they went
    rows = [[float(i), 9.999 + 0.0002 * i, 20.0] for i in range(11)]
    inside = [r[0] for r in rows if distance_km((r[1], r[2]), (10.0, 20.0)) * 1000 <= 30]
    assert inside == [4.0, 5.0, 6.0]
    kept = [r[0] for r in trim_track(cols, rows, [zone])]
    # widened a point each side at a time while the gap is ZONE_GAP_S or less: 4 s, 6 s, then 8 s
    assert kept == [0.0, 1.0, 9.0, 10.0]
    assert ZONE_GAP_S > 5  # what the clients break a line at

    # a cut at either end isn't widened: nothing is drawn across it
    assert [r[0] for r in trim_track(cols, rows[4:], [zone])] == [7.0, 8.0, 9.0, 10.0]
    # two cuts that meet as they widen become one
    zones = [zone, zone_of(lat=10.0012, radius_m=20)]
    rows = [[float(i), 9.999 + 0.0002 * i, 20.0] for i in range(21)]
    kept = [r[0] for r in trim_track(cols, rows, zones)]
    # inside: 4-6 and 10-12; the first widens to 2-8, the second then reaches back across it
    assert kept == [0.0, 1.0] + [float(i) for i in range(14, 21)]
    assert trim_track(cols, rows, []) is rows and trim_metrics({"a": 1}, []) == {"a": 1}
