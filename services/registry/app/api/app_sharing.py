"""The website's sharing (docs/plans/2026-12-20-canstream-web.md, step 3): shares of a drive
or of every drive of a car with people who have signed in, the search for those people, and
the owner's privacy zones. Only the owner changes or removes a share; the person it is for
can only hide it from their own lists. Reading a shared drive goes through
app/services/sharing.py, from the drive routes in app_api.py."""

from datetime import UTC, datetime

from fastapi import APIRouter, Depends, HTTPException, Query, Response
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session, joinedload

from app.auth import current_user
from app.db import get_db
from app.models import PrivacyZone, RecordingSession, Share, User, Vehicle
from app.schemas.app_api import (
    HiddenIn,
    ShareIn,
    ShareOut,
    SharesOut,
    ShareUpdate,
    ZoneIn,
    ZoneOut,
)
from app.schemas.sessions import PersonOut
from app.services.sessions import is_open
from app.services.sharing import active, find_people, new_shift, person_out

router = APIRouter(prefix="/app", tags=["app"])

MAX_ZONES = 20


def _field_error(field: str, message: str) -> HTTPException:
    """A 422 shaped like FastAPI's own validation errors, so a client shows it at the field."""
    return HTTPException(status_code=422, detail=[{"loc": ["body", field], "msg": message, "type": "value_error"}])


def _future(ends_at: datetime | None, now: datetime) -> None:
    if ends_at is not None and ends_at <= now:
        raise _field_error("ends_at", "The end has to be in the future")


@router.get("/people", response_model=list[PersonOut])
def people(q: str = Query("", max_length=100), user: User = Depends(current_user), db: Session = Depends(get_db)):
    """People who have signed in whose name or email contains `q` (two characters or more),
    to share with; never the caller."""
    return [person_out(p) for p in find_people(db, user, q)]


def _shares_out(db: Session, shares: list[Share], now: datetime) -> list[dict]:
    pks = {s.session_pk for s in shares if s.session_pk is not None}
    drives = {r.id: r for r in db.query(RecordingSession).filter(RecordingSession.id.in_(pks))} if pks else {}
    vehicle_ids = {s.vehicle_id for s in shares if s.vehicle_id is not None}
    vehicle_ids |= {r.vehicle_id for r in drives.values() if r.vehicle_id is not None}
    names = dict(db.query(Vehicle.id, Vehicle.name).filter(Vehicle.id.in_(vehicle_ids))) if vehicle_ids else {}
    out = []
    for s in shares:
        drive = drives.get(s.session_pk)
        vehicle_id = s.vehicle_id if s.vehicle_id is not None else (drive.vehicle_id if drive else None)
        out.append({
            "id": s.id, "kind": "drive" if s.session_pk is not None else "car",
            "source_session": drive.source_session if drive else None,
            "started_at": drive.started_at if drive else None,
            "vehicle_id": vehicle_id, "vehicle_name": names.get(vehicle_id),
            "owner": person_out(s.owner), "grantee": person_out(s.grantee),
            "include_live": s.include_live, "ends_at": s.ends_at, "created_at": s.created_at,
            "active": s.ends_at is None or s.ends_at > now, "hidden": s.hidden_at is not None,
            "waiting": drive is not None and not s.include_live and is_open(
                ended_at=drive.ended_at, started_at=drive.started_at,
                last_frame_received_at=drive.last_frame_received_at, now=now),
        })
    return out


@router.get("/shares", response_model=SharesOut)
def my_shares(user: User = Depends(current_user), db: Session = Depends(get_db)):
    """What the caller shares (ended shares too, until removed) and what is shared with them
    (active shares only: an ended one gives nothing)."""
    now = datetime.now(UTC)
    shares = db.query(Share).options(joinedload(Share.owner), joinedload(Share.grantee)).order_by(
        Share.created_at.desc(), Share.id.desc())
    by_me = shares.filter(Share.owner_id == user.id, Share.revoked_at.is_(None)).all()
    with_me = shares.filter(Share.grantee_id == user.id, active(now)).all()
    return {"by_me": _shares_out(db, by_me, now), "with_me": _shares_out(db, with_me, now)}


@router.post("/shares", response_model=list[ShareOut], status_code=201)
def create_shares(body: ShareIn, user: User = Depends(current_user), db: Session = Depends(get_db)):
    """Share one of the caller's drives, or every drive of one of their cars, with each person
    in `grantee_ids`. Someone who has it already is refused (409), so the caller changes that
    share instead; an ended share of the same thing is replaced."""
    now = datetime.now(UTC)
    _future(body.ends_at, now)
    if body.source_session is not None:
        drive = (db.query(RecordingSession)
                 .filter(RecordingSession.source_session == body.source_session,
                         RecordingSession.user_sub == user.sub, RecordingSession.user_sub.is_not(None))
                 .order_by(RecordingSession.id.desc()).first())
        if drive is None:
            raise HTTPException(status_code=404, detail="session not found")
        target_column, target_id = Share.session_pk, drive.id
    else:
        car = db.query(Vehicle).filter(Vehicle.id == body.vehicle_id, Vehicle.user_id == user.id).first()
        if car is None:
            raise HTTPException(status_code=404, detail="vehicle not found")
        target_column, target_id = Share.vehicle_id, car.id

    ids = list(dict.fromkeys(body.grantee_ids))
    grantees = db.query(User).filter(User.id.in_(ids), User.sub.is_not(None), User.id != user.id).all()
    if len(grantees) != len(ids):
        raise _field_error("grantee_ids", "Only people who have signed in to CANStream, and not yourself")

    already = db.query(Share).filter(target_column == target_id, Share.grantee_id.in_(ids),
                                     Share.revoked_at.is_(None)).all()
    still = [s for s in already if s.ends_at is None or s.ends_at > now]
    if still:
        names = ", ".join(sorted(s.grantee.name for s in still))
        raise HTTPException(status_code=409, detail=f"{names} already {'has' if len(still) == 1 else 'have'} access")
    for ended in already:
        ended.revoked_at = now

    target = {"session_pk": target_id} if target_column is Share.session_pk else {"vehicle_id": target_id}
    made = [Share(owner_id=user.id, grantee_id=g.id, include_live=body.include_live, ends_at=body.ends_at, **target)
            for g in sorted(grantees, key=lambda g: ids.index(g.id))]
    db.add_all(made)
    try:
        db.commit()
    except IntegrityError:  # the same share made at the same moment by another request
        db.rollback()
        raise HTTPException(status_code=409, detail="already shared: reload to see who has access")
    for s in made:
        db.refresh(s)
    return _shares_out(db, made, now)


def _own_share(db: Session, user: User, share_id: int) -> Share:
    share = db.query(Share).filter(Share.id == share_id, Share.owner_id == user.id, Share.revoked_at.is_(None)).first()
    if share is None:
        raise HTTPException(status_code=404, detail="share not found")
    return share


@router.put("/shares/{share_id}", response_model=ShareOut)
def change_share(share_id: int, body: ShareUpdate, user: User = Depends(current_user), db: Session = Depends(get_db)):
    """Change one of the caller's shares: its live view and its end (a new end brings an
    ended share back)."""
    now = datetime.now(UTC)
    share = _own_share(db, user, share_id)
    _future(body.ends_at, now)
    share.include_live, share.ends_at, share.updated_at = body.include_live, body.ends_at, now
    db.commit()
    db.refresh(share)
    return _shares_out(db, [share], now)[0]


@router.delete("/shares/{share_id}", status_code=204)
def remove_share(share_id: int, user: User = Depends(current_user), db: Session = Depends(get_db)):
    """Remove one of the caller's shares: the person stops seeing it at once."""
    share = _own_share(db, user, share_id)
    share.revoked_at = share.updated_at = datetime.now(UTC)
    db.commit()
    return Response(status_code=204)


@router.put("/shares/{share_id}/hidden", response_model=ShareOut)
def hide_share(share_id: int, body: HiddenIn, user: User = Depends(current_user), db: Session = Depends(get_db)):
    """Hide an active share made for the caller from their own lists, or show it again. It
    keeps giving access: the drive's link still opens."""
    now = datetime.now(UTC)
    share = db.query(Share).filter(Share.id == share_id, Share.grantee_id == user.id, active(now)).first()
    if share is None:
        raise HTTPException(status_code=404, detail="share not found")
    share.hidden_at = now if body.hidden else None
    db.commit()
    db.refresh(share)
    return _shares_out(db, [share], now)[0]


@router.get("/zones", response_model=list[ZoneOut])
def my_zones(user: User = Depends(current_user), db: Session = Depends(get_db)):
    return db.query(PrivacyZone).filter(PrivacyZone.owner_id == user.id).order_by(PrivacyZone.name, PrivacyZone.id).all()


@router.post("/zones", response_model=ZoneOut, status_code=201)
def add_zone(body: ZoneIn, user: User = Depends(current_user), db: Session = Depends(get_db)):
    """A new privacy zone: everyone the caller shares with stops seeing inside it, in past
    drives too."""
    if db.query(PrivacyZone).filter(PrivacyZone.owner_id == user.id).count() >= MAX_ZONES:
        raise HTTPException(status_code=422, detail=f"at most {MAX_ZONES} privacy zones")
    zone = PrivacyZone(owner_id=user.id, **body.model_dump(), **new_shift(body.radius_m))
    db.add(zone)
    db.commit()
    db.refresh(zone)
    return zone


def _own_zone(db: Session, user: User, zone_id: int) -> PrivacyZone:
    zone = db.query(PrivacyZone).filter(PrivacyZone.id == zone_id, PrivacyZone.owner_id == user.id).first()
    if zone is None:
        raise HTTPException(status_code=404, detail="zone not found")
    return zone


@router.put("/zones/{zone_id}", response_model=ZoneOut)
def change_zone(zone_id: int, body: ZoneIn, user: User = Depends(current_user), db: Session = Depends(get_db)):
    """Rename, move or resize a zone. Moving keeps its shift; a new size gets a new one, since
    the old one belongs to the old size."""
    zone = _own_zone(db, user, zone_id)
    changes = body.model_dump()
    if body.radius_m != zone.radius_m:
        changes |= new_shift(body.radius_m)
    for key, value in changes.items():
        setattr(zone, key, value)
    zone.updated_at = datetime.now(UTC)
    db.commit()
    db.refresh(zone)
    return zone


@router.delete("/zones/{zone_id}", status_code=204)
def delete_zone(zone_id: int, user: User = Depends(current_user), db: Session = Depends(get_db)):
    db.delete(_own_zone(db, user, zone_id))
    db.commit()
    return Response(status_code=204)
