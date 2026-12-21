"""The people, cars, drives and shares the sharing and live tests set up: users signed in through
a faked authentik, and rows written straight into the test database (TEST_DATABASE_URL)."""

import time
from types import SimpleNamespace

import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric import rsa
from fastapi.testclient import TestClient
from sqlalchemy import text

from app import auth
from app.config import settings
from app.db import engine
from app.main import app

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


def bearer(sub, lasts_s=600):
    now = int(time.time())
    claims = {"iss": settings.authentik_issuer, "aud": settings.authentik_audience, "sub": sub, "iat": now, "exp": now + lasts_s}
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


def make_vehicle_state():
    """An empty vehicle_state (services/vehicle_state/app/store.py), with the columns the registry reads."""
    with engine.begin() as c:
        c.execute(text("CREATE SCHEMA IF NOT EXISTS telemetry; DROP TABLE IF EXISTS telemetry.vehicle_state;"
                       " CREATE TABLE telemetry.vehicle_state (t timestamptz, source_session text, device_id text,"
                       " lat float, lon float, speed_kph float, gps_speed_kph float, rpm float, throttle_pct float,"
                       " brake_on bool, gear float, prndl text, brake_kpa float, coolant_c float, heading_deg float,"
                       " gyro_mean jsonb, imu_samples int, imu_up jsonb, accel_cov jsonb, accel_peaks jsonb,"
                       " gps_fixes int, written_at timestamptz, PRIMARY KEY (source_session, device_id, t))"))
