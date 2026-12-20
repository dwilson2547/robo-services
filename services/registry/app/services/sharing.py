"""Who may read a drive, and what a reader who isn't its owner sees
(docs/plans/2026-12-20-canstream-web.md, step 3).

A drive is readable by its owner (the account it was recorded under, `sessions.user_sub`)
and by anyone an active share covers: a share of that drive, or of its car. Everyone but
the owner sees it through the owner's privacy zones: the route's points, the per-second
values they carry and the located moments inside a zone are left out. Summary figures
(distance, time, speeds, counts) stay whole."""

import copy
from dataclasses import dataclass, field
from datetime import datetime

from fastapi import HTTPException
from sqlalchemy import and_, or_, select
from sqlalchemy.orm import Session, aliased
from sqlalchemy.sql.elements import ColumnElement

from app.auth import PLACEHOLDER_DOMAIN
from app.models import PrivacyZone, RecordingSession, Share, User
from app.services.tracks import distance_km

# A cut in a shared route spans more than this, so the clients break the line there instead
# of drawing it across the zone: both split a route at fixes more than 5 s apart (the app's
# RouteTrack.MAX_GAP_S, the site's MAX_GAP_S in src/lib/track.ts).
ZONE_GAP_S = 6.0


def active(now: datetime) -> ColumnElement[bool]:
    """A share that is neither removed nor past its end."""
    return and_(Share.revoked_at.is_(None), or_(Share.ends_at.is_(None), Share.ends_at > now))


def covered_for(user: User, now: datetime, *, listed_only: bool = False) -> ColumnElement[bool]:
    """Sessions an active share gives `user`: a share of the session, or of its car, made by
    the account the session was recorded under. `listed_only` leaves out shares the user
    hid from their lists (hiding doesn't take access away)."""
    owner = aliased(User)
    conditions = [
        Share.grantee_id == user.id,
        active(now),
        owner.sub == RecordingSession.user_sub,
        or_(Share.session_pk == RecordingSession.id,
            and_(Share.vehicle_id.is_not(None), Share.vehicle_id == RecordingSession.vehicle_id)),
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


def in_a_zone(zones: list[PrivacyZone], lat: float | None, lon: float | None) -> bool:
    if lat is None or lon is None:
        return False
    return any(distance_km((lat, lon), (z.lat, z.lon)) * 1000 <= z.radius_m for z in zones)


def trim_track(columns: list[str], rows: list[list], zones: list[PrivacyZone]) -> list[list]:
    """A route without its points inside the zones. Each cut is widened until the points
    either side of it are more than ZONE_GAP_S apart, so no client draws a line across it."""
    if not zones or not rows:
        return rows
    i_s, i_lat, i_lon = columns.index("s"), columns.index("lat"), columns.index("lon")
    drop = [in_a_zone(zones, r[i_lat], r[i_lon]) for r in rows]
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


def trim_metrics(metrics: dict, zones: list[PrivacyZone]) -> dict:
    """A drive summary without the located moments inside the zones (corners, braking,
    road hits, the roughest stretch); its figures stay whole."""
    if not zones:
        return metrics
    out = copy.deepcopy(metrics)

    def outside(items):
        return [x for x in items if not (isinstance(x, dict) and in_a_zone(zones, x.get("lat"), x.get("lon")))]

    for key in ("corners", "braking_events"):
        if isinstance(out.get(key), list):
            out[key] = outside(out[key])
    road = out.get("road")
    if isinstance(road, dict):
        if isinstance(road.get("hits"), list):
            road["hits"] = outside(road["hits"])
        worst = road.get("roughest_500m")
        if isinstance(worst, dict) and in_a_zone(zones, worst.get("lat"), worst.get("lon")):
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
