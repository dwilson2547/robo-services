"""Who may read a drive, and what a reader who isn't its owner sees
(docs/plans/2026-12-20-canstream-web.md, step 3).

A drive is readable by its owner (the account it was recorded under, `sessions.user_sub`)
and by anyone an active share covers: a share of that drive, or of its car. A drive still
recording is covered only by a share with `include_live`; the others cover it once it is over.
Everyone but the owner sees a drive through the owner's privacy zones: the route's points, the
per-second values they carry and the located moments inside a zone's hidden area are left
out. Summary figures (distance, time, speeds, counts) stay whole."""

import copy
import math
import secrets
from dataclasses import dataclass, field
from datetime import datetime

from fastapi import HTTPException
from sqlalchemy import and_, or_, select
from sqlalchemy.orm import Session, aliased
from sqlalchemy.sql.elements import ColumnElement

from app.auth import PLACEHOLDER_DOMAIN
from app.models import PrivacyZone, RecordingSession, Share, User
from app.services.sessions import open_sessions
from app.services.tracks import distance_km

# A cut in a shared route spans more than this, so the clients break the line there instead
# of drawing it across the zone: both split a route at fixes more than 5 s apart (the app's
# RouteTrack.MAX_GAP_S, the site's MAX_GAP_S in src/lib/track.ts).
ZONE_GAP_S = 6.0

# What a zone hides reaches further than the circle its owner drew, by half its radius or by
# this much, whichever is more (see hidden_area)
MIN_SLACK_M = 150.0
M_PER_DEGREE = math.radians(1) * 6371008.8  # of latitude, on the sphere distance_km uses


def active(now: datetime) -> ColumnElement[bool]:
    """A share that is neither removed nor past its end."""
    return and_(Share.revoked_at.is_(None), or_(Share.ends_at.is_(None), Share.ends_at > now))


def covered_for(user: User, now: datetime, *, listed_only: bool = False) -> ColumnElement[bool]:
    """Sessions an active share gives `user`: a share of the session, or of its car, made by
    the account the session was recorded under; while it is still recording, only a share
    with `include_live`. `listed_only` leaves out shares the user hid from their lists (hiding
    doesn't take access away)."""
    owner = aliased(User)
    conditions = [
        Share.grantee_id == user.id,
        active(now),
        owner.sub == RecordingSession.user_sub,
        or_(Share.session_pk == RecordingSession.id,
            and_(Share.vehicle_id.is_not(None), Share.vehicle_id == RecordingSession.vehicle_id)),
        or_(Share.include_live, ~open_sessions(now)),
    ]
    if listed_only:
        conditions.append(Share.hidden_at.is_(None))
    return select(Share.id).join(owner, owner.id == Share.owner_id).where(*conditions).exists()


@dataclass
class Reading:
    """A drive as the caller may read it: `owner` is None when it is the caller's own;
    otherwise `zones` are the owner's, to trim what the caller sees."""

    row: RecordingSession
    owner: User | None = None
    zones: list[PrivacyZone] = field(default_factory=list)


def readable_session(db: Session, user: User, source_session: str, now: datetime) -> Reading:
    """The caller's own session, else one shared with them; 404 for anything else, so a
    guessed id tells a stranger nothing."""
    if user.sub is None:
        raise HTTPException(status_code=404, detail="session not found")
    by_id = db.query(RecordingSession).filter(RecordingSession.source_session == source_session)
    own = by_id.filter(RecordingSession.user_sub == user.sub).order_by(RecordingSession.id.desc()).first()
    if own is not None:
        return Reading(own)
    shared = by_id.filter(covered_for(user, now)).order_by(RecordingSession.id.desc()).first()
    if shared is None:
        raise HTTPException(status_code=404, detail="session not found")
    owner = db.query(User).filter(User.sub == shared.user_sub).one()
    zones = db.query(PrivacyZone).filter(PrivacyZone.owner_id == owner.id).all()
    return Reading(shared, owner, zones)


def slack_m(radius_m: float) -> float:
    return max(MIN_SLACK_M, radius_m / 2)


def new_shift(radius_m: float) -> dict[str, float]:
    """A random shift for a zone of this radius: anywhere within its slack, evenly by area."""
    rng = secrets.SystemRandom()
    away, bearing = slack_m(radius_m) * math.sqrt(rng.random()), rng.uniform(0, 2 * math.pi)
    return {"shift_north_m": away * math.cos(bearing), "shift_east_m": away * math.sin(bearing)}


@dataclass(frozen=True)
class Area:
    lat: float
    lon: float
    radius_m: float

    def holds(self, lat: float | None, lon: float | None) -> bool:
        if lat is None or lon is None:
            return False
        return distance_km((lat, lon), (self.lat, self.lon)) * 1000 <= self.radius_m


def hidden_area(zone: PrivacyZone) -> Area:
    """What a zone hides: all of the circle its owner drew and some way round it, off-centre by
    the zone's own shift, so the edge where a route is cut says nothing exact about the pin."""
    # the shift is at most the slack, so adding the slack to the radius covers the whole circle
    east = M_PER_DEGREE * max(math.cos(math.radians(zone.lat)), 0.01)
    return Area(zone.lat + zone.shift_north_m / M_PER_DEGREE, zone.lon + zone.shift_east_m / east,
                zone.radius_m + slack_m(zone.radius_m))


def _hidden(areas: list[Area], lat: float | None, lon: float | None) -> bool:
    return any(a.holds(lat, lon) for a in areas)


def trim_track(columns: list[str], rows: list[list], zones: list[PrivacyZone]) -> list[list]:
    """A route without its points in the zones' hidden areas. Each cut is widened until the points
    either side of it are more than ZONE_GAP_S apart, so no client draws a line across it."""
    if not zones or not rows:
        return rows
    areas = [hidden_area(z) for z in zones]
    i_s, i_lat, i_lon = columns.index("s"), columns.index("lat"), columns.index("lon")
    drop = [_hidden(areas, r[i_lat], r[i_lon]) for r in rows]
    s = [r[i_s] for r in rows]
    n = len(rows)
    i = 0
    while i < n:
        if not drop[i]:
            i += 1
            continue
        lo = i - 1
        hi = i
        while hi < n and drop[hi]:
            hi += 1
        # lo and hi are the kept points either side of the cut (or past an end)
        while lo >= 0 and hi < n and s[hi] - s[lo] <= ZONE_GAP_S:
            drop[lo] = drop[hi] = True
            while lo >= 0 and drop[lo]:
                lo -= 1
            while hi < n and drop[hi]:
                hi += 1
        i = hi
    return [r for r, d in zip(rows, drop) if not d]


def trim_moments(moments: list, zones: list[PrivacyZone]) -> list:
    """Located moments (corners, braking, road hits) without the ones in the zones' hidden areas."""
    areas = [hidden_area(z) for z in zones]
    return [m for m in moments if not (isinstance(m, dict) and _hidden(areas, m.get("lat"), m.get("lon")))]


def trim_metrics(metrics: dict, zones: list[PrivacyZone]) -> dict:
    """A drive summary without the located moments in the zones' hidden areas (corners,
    braking, road hits, the roughest stretch); its figures stay whole."""
    if not zones:
        return metrics
    out = copy.deepcopy(metrics)
    for key in ("corners", "braking_events"):
        if isinstance(out.get(key), list):
            out[key] = trim_moments(out[key], zones)
    road = out.get("road")
    if isinstance(road, dict):
        if isinstance(road.get("hits"), list):
            road["hits"] = trim_moments(road["hits"], zones)
        worst = road.get("roughest_500m")
        if worst is not None and not trim_moments([worst], zones):
            road["roughest_500m"] = None
    return out


def person_out(user: User) -> dict:
    """Someone as others see them: no email when authentik never shared one (a placeholder)."""
    return {"id": user.id, "name": user.name,
            "email": None if user.email.endswith(PLACEHOLDER_DOMAIN) else user.email}


def find_people(db: Session, user: User, q: str, limit: int = 10) -> list[User]:
    """People who have signed in (a sub), but not the caller, whose name or real email
    contains `q`."""
    q = q.strip()
    if len(q) < 2:
        return []
    like = "%" + q.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"
    real_email = and_(~User.email.endswith(PLACEHOLDER_DOMAIN), User.email.ilike(like, escape="\\"))
    return (db.query(User)
            .filter(User.sub.is_not(None), User.id != user.id, or_(User.name.ilike(like, escape="\\"), real_email))
            .order_by(User.name, User.id).limit(limit).all())
