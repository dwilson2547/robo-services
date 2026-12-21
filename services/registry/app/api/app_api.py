"""The phone app's API, which the website uses too: everything here needs the user's
authentik token (app/auth.py). Writes only ever touch the user's own rows; a drive is
also readable by people its owner shared it with (app_sharing.py), through the owner's
privacy zones. This prefix is the only part of the registry exposed publicly."""

from typing import Literal

from pydantic import BaseModel
from fastapi import APIRouter, Depends, Header, HTTPException, Query, Response
from fastapi.responses import StreamingResponse
from sqlalchemy import func, or_
from sqlalchemy.orm import Session, joinedload

from app import device_tokens
from app.auth import current_user, current_user_or_device, signed_in, user_for_sub
from app.db import SessionLocal, get_db
from datetime import UTC, datetime

from app.api.sessions import summary_out
from app.models import (
    Dbc, Device, RecordingSession, SessionFrame, SessionSummary, Share, Track, User, Vehicle, VehicleRoadScale,
)
from app.schemas.app_api import (
    AppCandidateOut, AppDeviceOut, AppDiscoverIn, AppDiscoverOut, AppIngestIn, AppIngestOut, AppTrackOut,
    DbcChoice, MeOut, RoadScaleIn, RoadScaleOut, VehicleIn, VehicleOut,
)
from app.services import live
from app.services import osm as osm_service
from app.services import tracks as track_service
from app.services import track_metrics
from app.config import settings
from app.schemas.sessions import AppSessionOut, SessionSummaryOut, TrackOut
from app.services.sessions import (
    TRACK_COLUMNS, delete_vehicle_state, derive_state, fetch_track, open_sessions, road_scale_of,
)
from app.services.sharing import active, covered_for, person_out, readable_session, trim_metrics, trim_track

import logging

log = logging.getLogger("registry.app_api")
router = APIRouter(prefix="/app", tags=["app"])


@router.get("/me", response_model=MeOut)
def me(user: User = Depends(current_user)):
    return user


@router.get("/dbcs", response_model=list[DbcChoice])
def list_dbcs(user: User = Depends(current_user), db: Session = Depends(get_db)):
    """DBCs a vehicle can use (names only; the content stays in the cluster)."""
    return db.query(Dbc).order_by(Dbc.name).all()


def _check_dbc(db: Session, body: VehicleIn) -> None:
    if body.dbc_id is not None and db.get(Dbc, body.dbc_id) is None:
        raise HTTPException(status_code=422, detail="unknown dbc_id")


@router.get("/vehicles", response_model=list[VehicleOut])
def list_vehicles(user: User = Depends(current_user), db: Session = Depends(get_db)):
    return db.query(Vehicle).filter(Vehicle.user_id == user.id).order_by(Vehicle.name).all()


@router.post("/vehicles", response_model=VehicleOut, status_code=201)
def create_vehicle(body: VehicleIn, user: User = Depends(current_user), db: Session = Depends(get_db)):
    _check_dbc(db, body)
    vehicle = Vehicle(user_id=user.id, **body.model_dump())
    db.add(vehicle)
    db.commit()
    db.refresh(vehicle)
    return vehicle


def _own(db: Session, user: User, vehicle_id: int) -> Vehicle:
    vehicle = db.query(Vehicle).filter(Vehicle.id == vehicle_id, Vehicle.user_id == user.id).first()
    if vehicle is None:  # someone else's is "not found" too, so ids reveal nothing
        raise HTTPException(status_code=404, detail="vehicle not found")
    return vehicle


@router.put("/vehicles/{vehicle_id}", response_model=VehicleOut)
def update_vehicle(vehicle_id: int, body: VehicleIn, user: User = Depends(current_user), db: Session = Depends(get_db)):
    vehicle = _own(db, user, vehicle_id)
    _check_dbc(db, body)
    # a field the caller leaves out keeps its value: the phone app never sends notes, so a save
    # there must not wipe the ones written on the website
    for field, value in body.model_dump(exclude_unset=True).items():
        setattr(vehicle, field, value)
    vehicle.updated_at = func.now()
    db.commit()
    db.refresh(vehicle)
    return vehicle


@router.delete("/vehicles/{vehicle_id}", status_code=204)
def delete_vehicle(vehicle_id: int, user: User = Depends(current_user), db: Session = Depends(get_db)):
    db.delete(_own(db, user, vehicle_id))
    db.commit()
    return Response(status_code=204)


def _road_scales(db: Session, vehicle_id: int) -> list[VehicleRoadScale]:
    return (db.query(VehicleRoadScale).filter(VehicleRoadScale.vehicle_id == vehicle_id)
            .order_by(VehicleRoadScale.valid_from).all())


@router.get("/vehicles/{vehicle_id}/road-scales", response_model=list[RoadScaleOut])
def list_road_scales(vehicle_id: int, user: User = Depends(current_user), db: Session = Depends(get_db)):
    """The vehicle's road scales (road.py), oldest first. None: the baseline, 1.0."""
    return _road_scales(db, _own(db, user, vehicle_id).id)


@router.post("/vehicles/{vehicle_id}/road-scales", response_model=list[RoadScaleOut])
def set_road_scale(vehicle_id: int, body: RoadScaleIn, user: User = Depends(current_user),
                   db: Session = Depends(get_db)):
    """Adds one road scale, or changes the one from the same time; the others stay, so drives
    before it keep theirs. drive-summary recomputes the summaries whose scale this changes;
    routes read the scale when they are fetched. Returns all of the vehicle's scales."""
    vehicle = _own(db, user, vehicle_id)
    row = (db.query(VehicleRoadScale)
           .filter(VehicleRoadScale.vehicle_id == vehicle.id, VehicleRoadScale.valid_from == body.valid_from).first())
    if row is None:
        db.add(VehicleRoadScale(vehicle_id=vehicle.id, **body.model_dump()))
    else:
        row.scale, row.note = body.scale, body.note
    db.commit()
    return _road_scales(db, vehicle.id)


@router.delete("/vehicles/{vehicle_id}/road-scales/{scale_id}", response_model=list[RoadScaleOut])
def delete_road_scale(vehicle_id: int, scale_id: int, user: User = Depends(current_user),
                      db: Session = Depends(get_db)):
    """Removes one road scale: its drives fall back to the one before it, or 1.0."""
    vehicle = _own(db, user, vehicle_id)
    gone = (db.query(VehicleRoadScale)
            .filter(VehicleRoadScale.id == scale_id, VehicleRoadScale.vehicle_id == vehicle.id).delete())
    if not gone:
        raise HTTPException(status_code=404, detail="road scale not found")
    db.commit()
    return _road_scales(db, vehicle.id)


def _my_session(db: Session, user: User, source_session: str) -> RecordingSession:
    """One of the caller's sessions (recorded under their account); 404 for anyone else's."""
    row = (
        db.query(RecordingSession)
        .filter(RecordingSession.source_session == source_session, RecordingSession.user_sub == user.sub)
        .order_by(RecordingSession.id.desc())
        .first()
    )
    if row is None or user.sub is None:
        raise HTTPException(status_code=404, detail="session not found")
    return row


@router.get("/sessions/{source_session}/summary", response_model=SessionSummaryOut)
def my_session_summary(source_session: str, user: User = Depends(current_user), db: Session = Depends(get_db)):
    """The drive summary of one of the caller's sessions, or of one shared with them (less
    the located moments inside the owner's privacy zones); 404 while it is not computed yet."""
    reading = readable_session(db, user, source_session, datetime.now(UTC))
    out = summary_out(db, reading.row)
    out["metrics"] = trim_metrics(out["metrics"], reading.zones)
    return out


RECORDING_GRACE_S = 5 * 60


@router.delete("/sessions/{source_session}", status_code=204)
def delete_my_session(source_session: str, user: User = Depends(current_user), db: Session = Depends(get_db)):
    """Delete one of the caller's drives: its vehicle_state rows in Timescale first, then
    the session (its frames, summary and discovery result go with it). Nothing is
    deleted if the Timescale part fails. A session still recording (no end, a frame in
    the last 5 minutes) is refused. Raw telemetry in iggy and the parquet archive stays."""
    row = _my_session(db, user, source_session)
    recent = row.last_frame_received_at is not None and \
        (datetime.now(UTC) - row.last_frame_received_at).total_seconds() < RECORDING_GRACE_S
    if row.ended_at is None and recent:
        raise HTTPException(status_code=409, detail="the session is still recording")
    if settings.timescale_database_url:
        try:
            delete_vehicle_state(settings.timescale_database_url, row.source_session, row.device_id)
        except Exception:  # psycopg2 errors and connection failures alike
            log.warning("deleting vehicle_state of session %s failed", row.source_session, exc_info=True)
            raise HTTPException(status_code=503, detail="could not delete the drive's snapshots; nothing was deleted")
    db.query(RecordingSession).filter(RecordingSession.id == row.id).delete(synchronize_session=False)
    db.commit()
    return Response(status_code=204)


@router.get("/sessions/{source_session}/frames")
def my_session_frames(source_session: str, user: User = Depends(current_user_or_device), db: Session = Depends(get_db)):

    """The frames (by base_timestamp_us) of one of the caller's sessions that reached the
    pipeline, so the phone's background catch-up sends only the rest
    (docs/plans/2026-11-04-reliable-uploads.md §1). 404 while the session is unknown.
    Also takes the phone's upload token, so catch-up works while signed out (§2)."""
    row = _my_session(db, user, source_session)
    bases = [b for (b,) in db.query(SessionFrame.base_timestamp_us)
             .filter(SessionFrame.session_pk == row.id).order_by(SessionFrame.base_timestamp_us)]
    return {"source_session": row.source_session, "ended": row.ended_at is not None,
            "frames_expected": row.frames_expected, "base_timestamp_us": bases}


@router.get("/sessions/{source_session}/track", response_model=TrackOut)
def my_session_track(source_session: str, user: User = Depends(current_user), db: Session = Depends(get_db)):
    """The route of one of the caller's sessions, or of one shared with them (cut where it
    runs through the owner's privacy zones), from its vehicle_state rows (empty for sessions
    recorded before those existed)."""
    reading = readable_session(db, user, source_session, datetime.now(UTC))
    row = reading.row
    if not settings.timescale_database_url:
        raise HTTPException(status_code=503, detail="Timescale is not configured")
    rows = fetch_track(settings.timescale_database_url, row.source_session, row.device_id,
                       road_scale=road_scale_of(db, row))
    return {"source_session": row.source_session, "columns": TRACK_COLUMNS,
            "rows": trim_track(TRACK_COLUMNS, rows, reading.zones)}


@router.get("/sessions/{source_session}/live", response_class=StreamingResponse)
def watch_session(source_session: str, authorization: str | None = Header(default=None)):
    """A drive as it is recorded, as server-sent events (app/services/live.py): the caller's
    own, or one shared with them with live view, cut by the owner's privacy zones as its route
    is. Ends when the drive does, when the caller may no longer watch it, or with their sign-in."""
    # not Depends(current_user): a database session it opened would stay open as long as the stream
    claims, token = signed_in(authorization)
    if not settings.timescale_database_url:
        raise HTTPException(status_code=503, detail="Timescale is not configured")
    with SessionLocal() as db:
        user_id = user_for_sub(db, claims["sub"], token).id
    view = live.View(source_session, user_id, until=datetime.fromtimestamp(claims["exp"], UTC))
    return StreamingResponse(live.events(view), media_type="text/event-stream",
                             headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"})


def _my_session_laps(db: Session, user: User, source_session: str):
    """One of the caller's sessions, its track and its laps against it. 404 when the
    session has no track (race mode picks one) or the track has no geometry to drive."""
    row = _my_session(db, user, source_session)
    if not settings.timescale_database_url:
        raise HTTPException(status_code=503, detail="Timescale is not configured")
    track = db.get(Track, row.track_id) if row.track_id else None
    course = track_metrics.Course(track.geometry, track.start_line) if track else None
    if course is None or course.length_m <= 0:
        raise HTTPException(status_code=404, detail="the session has no track with a geometry")
    rows = track_metrics.fetch_lap_rows(settings.timescale_database_url, row.source_session, row.device_id)
    laps = track_metrics.session_laps(rows, course, track.id, track.name, row.source_session, row.device_id)
    return row, track, course, laps


@router.get("/sessions/{source_session}/laps")
def my_session_laps(source_session: str, user: User = Depends(current_user), db: Session = Depends(get_db)):
    """The laps of one of the caller's sessions against its track: the session's 1 s
    vehicle_state rows snapped to the track's geometry, split at the start/finish
    (the s-wrap), each with its times, speeds and whether it is a full lap."""
    row, track, course, laps = _my_session_laps(db, user, source_session)
    return {"source_session": row.source_session,
            "track": {"id": track.id, "name": track.name, "length_m": round(course.length_m, 1)},
            "laps": track_metrics.lap_summaries(laps)}


@router.get("/sessions/{source_session}/laps/delta")
def my_session_delta(source_session: str, user: User = Depends(current_user), db: Session = Depends(get_db),
                     reference: int = Query(None, description="lap number; default the fastest complete lap"),
                     comparison: int = Query(None, description="lap number; default the latest complete lap")):
    """Delta-time of one lap against another: cumulative time gained/lost every 10 m
    of the track (pipelines.md Tier 1). Positive is the comparison running slower."""
    _, _, _, laps = _my_session_laps(db, user, source_session)
    summaries = track_metrics.lap_summaries(laps)
    complete = [s["lap_number"] for s in summaries if s["complete"]]
    if not complete:
        raise HTTPException(status_code=404, detail="no complete laps in this session")
    if reference is not None and reference not in complete:
        raise HTTPException(status_code=404, detail=f"no complete lap {reference} in this session")
    if comparison is not None and comparison not in complete:
        raise HTTPException(status_code=404, detail=f"no complete lap {comparison} in this session")
    ref = reference if reference is not None else min(
        complete, key=lambda n: next(s["duration_s"] for s in summaries if s["lap_number"] == n))
    cmp_ = comparison if comparison is not None else max(complete)
    if ref == cmp_:
        raise HTTPException(status_code=404, detail="reference and comparison are the same lap")
    by_number = {lap.lap_number: lap for lap in laps}
    return {"source_session": source_session, "reference": ref, "comparison": cmp_,
            "delta": track_metrics.delta_trace(laps, by_number[ref], by_number[cmp_])}


@router.get("/sessions/{source_session}/laps/{lap_number}/sectors")
def my_session_sectors(source_session: str, lap_number: int, user: User = Depends(current_user),
                       db: Session = Depends(get_db), divisions: int = Query(4, ge=2, le=12)):
    """One lap in equal sectors of the track: time in each, entry/exit/min/mean/max
    speed. User-defined s-ranges (a segments table) come later; these are automatic."""
    _, _, _, laps = _my_session_laps(db, user, source_session)
    lap = next((l for l in laps if l.lap_number == lap_number), None)
    if lap is None:
        raise HTTPException(status_code=404, detail=f"no lap {lap_number} in this session")
    return {"source_session": source_session, "lap_number": lap_number,
            "sectors": track_metrics.sector_stats(lap, divisions)}



def _headline(metrics: dict) -> dict:
    speed = metrics.get("speed_kph") or {}
    road = metrics.get("road") or {}
    return {
        "distance_km": (metrics.get("distance_km") or {}).get("gps"),
        "duration_s": metrics.get("duration_s"),
        "moving_s": metrics.get("moving_s"),
        "avg_moving_kph": speed.get("avg_moving"),
        "max_kph": speed.get("max_can") if speed.get("max_can") is not None else speed.get("max_gps"),
        # the road's shares, for a list's road bar; null before road metrics (version 9) or without the IMU
        "road": {"rated_km": road.get("rated_km") or 0.0, "km_by_level": road.get("km_by_level") or {}}
        if road.get("axis") else None,
    }


def _session_out(row: RecordingSession, vehicle_name: str | None, metrics: dict | None, now: datetime,
                 owner: dict | None = None, shared_with: list[dict] | None = None) -> dict:
    """A session as the history list and the drive page show it: `owner` when it isn't the
    caller's, `shared_with` (the caller's own) who an active share lets see it."""
    state = derive_state(
        ended_at=row.ended_at, frames_expected=row.frames_expected, frames_received=row.frames_received,
        started_at=row.started_at, last_frame_received_at=row.last_frame_received_at, now=now,
    )
    return {
        "source_session": row.source_session, "device_id": row.device_id, "mode": row.mode,
        "started_at": row.started_at, "ended_at": row.ended_at,
        "state": state.state, "completeness_pct": state.completeness_pct,
        "vehicle_id": row.vehicle_id, "vehicle_name": vehicle_name,
        "summary": _headline(metrics) if metrics else None,
        "owner": owner, "shared_with": shared_with or [],
        "last_heard_at": row.last_frame_received_at,
        "watching": live.watching(row.source_session, row.device_id) if owner is None else [],
    }


def _people(db: Session, user: User, rows: list[RecordingSession], now: datetime) -> tuple[dict, dict]:
    """For a page of sessions, by session id: the owner of each one that isn't the caller's,
    and who active shares let see each of the caller's own."""
    subs = {r.user_sub for r in rows if r.user_sub != user.sub}
    by_sub = {u.sub: person_out(u) for u in db.query(User).filter(User.sub.in_(subs))} if subs else {}
    owners = {r.id: by_sub.get(r.user_sub) for r in rows if r.user_sub != user.sub}
    audience: dict[int, list[dict]] = {}
    mine = [r for r in rows if r.user_sub == user.sub]
    if mine:
        shares = db.query(Share).options(joinedload(Share.grantee)).filter(Share.owner_id == user.id, active(now)).all()
        for r in mine:
            people = {s.grantee.id: s.grantee for s in shares
                      if s.session_pk == r.id or (s.vehicle_id is not None and s.vehicle_id == r.vehicle_id)}
            audience[r.id] = [person_out(p) for p in sorted(people.values(), key=lambda p: (p.name, p.id))]
    return owners, audience


def _sessions_with_names(db: Session):
    return (
        db.query(RecordingSession, Vehicle.name, SessionSummary.metrics)
        .outerjoin(Vehicle, Vehicle.id == RecordingSession.vehicle_id)
        .outerjoin(SessionSummary, SessionSummary.session_pk == RecordingSession.id)
    )


@router.get("/sessions", response_model=list[AppSessionOut])
def my_sessions(
    limit: int = Query(30, ge=1, le=200),
    offset: int = Query(0, ge=0),
    vehicle_id: int | None = Query(None, description="only this vehicle's sessions"),
    whose: Literal["mine", "shared", "all"] = Query("mine", description="the caller's, shared with them, or both"),
    recording: bool = Query(False, description="only the ones still being recorded"),
    user: User = Depends(current_user),
    db: Session = Depends(get_db),
):
    """Sessions newest first, each with its vehicle's name and, once drive-summary has
    written it, a summary headline: the caller's own (recorded under their account; the
    phone's list), the ones active shares give them (less those they hid), or both."""
    if user.sub is None:
        return []
    now = datetime.now(tz=UTC)
    mine = RecordingSession.user_sub == user.sub
    shared = covered_for(user, now, listed_only=True)
    query = _sessions_with_names(db).filter({"mine": mine, "shared": shared, "all": or_(mine, shared)}[whose])
    if vehicle_id is not None:
        query = query.filter(RecordingSession.vehicle_id == vehicle_id)
    if recording:
        query = query.filter(open_sessions(now))
    rows = (
        query.order_by(RecordingSession.started_at.desc().nulls_last(), RecordingSession.id.desc())
        .offset(offset)
        .limit(limit)
        .all()
    )
    owners, audience = _people(db, user, [row for row, _, _ in rows], now)
    return [_session_out(row, vehicle_name, metrics, now, owners.get(row.id), audience.get(row.id))
            for row, vehicle_name, metrics in rows]


@router.get("/sessions/{source_session}", response_model=AppSessionOut)
def my_session(source_session: str, user: User = Depends(current_user), db: Session = Depends(get_db)):
    """One of the caller's sessions, or one shared with them, as the history list shows it;
    404 for anything else."""
    now = datetime.now(tz=UTC)
    row = readable_session(db, user, source_session, now).row
    _, vehicle_name, metrics = _sessions_with_names(db).filter(RecordingSession.id == row.id).one()
    owners, audience = _people(db, user, [row], now)
    return _session_out(row, vehicle_name, metrics, now, owners.get(row.id), audience.get(row.id))


# ── tracks: shared by everyone (a track is a place); found and added from OSM ──

MAX_DISCOVER_RADIUS_M = 160_934  # 100 mi


def _track_out(t: Track, user: User, origin: tuple[float, float] | None) -> dict:
    c = track_service.center(t.geometry)
    return {
        "id": t.id, "name": t.name, "source": t.source,
        "center": list(c) if c else None,
        "distance_km": round(track_service.distance_km(origin, c), 2) if origin and c else None,
        "has_start_line": t.start_line is not None,
        "added_by_me": t.added_by_user_id == user.id,
        "geometry": t.geometry,
        "start_line": t.start_line,
    }


@router.get("/tracks", response_model=list[AppTrackOut])
def list_tracks(lat: float | None = None, lon: float | None = None,
                user: User = Depends(current_user), db: Session = Depends(get_db)):
    """Every track; nearest first when the phone says where it is, else by name."""
    origin = (lat, lon) if lat is not None and lon is not None else None
    out = [_track_out(t, user, origin) for t in db.query(Track).all()]
    if origin:
        out.sort(key=lambda t: (t["distance_km"] is None, t["distance_km"] or 0, t["name"]))
    else:
        out.sort(key=lambda t: t["name"].lower())
    return out


@router.post("/tracks/discover", response_model=AppDiscoverOut)
def discover_tracks(body: AppDiscoverIn, user: User = Depends(current_user), db: Session = Depends(get_db)):
    """OSM tracks within radius_m (at most 100 mi) of a point or a US ZIP code."""
    if body.zip is not None:
        zip_code = body.zip.strip()
        if not (len(zip_code) == 5 and zip_code.isdigit()):
            raise HTTPException(status_code=422, detail="zip must be 5 digits")
        try:
            found = osm_service.geocode_zip(zip_code)
        except Exception:
            raise HTTPException(status_code=502, detail="ZIP lookup unavailable; try again or search nearby")
        if found is None:
            raise HTTPException(status_code=404, detail=f"ZIP {zip_code} not found")
        lat, lon, label = found
    elif body.lat is not None and body.lon is not None:
        lat, lon, label = body.lat, body.lon, "your location"
    else:
        raise HTTPException(status_code=422, detail="give lat and lon, or zip")
    radius = max(1_000, min(body.radius_m, MAX_DISCOVER_RADIUS_M))
    try:
        token, candidates = track_service.discover(db, lat, lon, radius)
    except Exception:
        raise HTTPException(status_code=502, detail="OSM track search unavailable; try again shortly")
    out = []
    for i, c in enumerate(candidates):
        cc = track_service.center(c["geometry"])
        out.append({
            "index": i, "name": c["name"], "geometry_type": c["geometry_type"],
            "center": list(cc) if cc else None,
            "distance_km": round(track_service.distance_km((lat, lon), cc), 2) if cc else None,
            "already_imported": c["already_imported"], "geometry": c["geometry"],
        })
    out.sort(key=lambda c: (c["distance_km"] is None, c["distance_km"] or 0))
    return {"token": token, "origin": [lat, lon], "origin_label": label, "candidates": out}


@router.post("/tracks/ingest", response_model=AppIngestOut)
def ingest_tracks(body: AppIngestIn, user: User = Depends(current_user), db: Session = Depends(get_db)):
    """Add candidates from a discover (by their index), recording who added them."""
    result = track_service.ingest(db, body.token, body.selected_indices, added_by=user.id)
    if result is None:
        raise HTTPException(status_code=410, detail="search expired; search again")
    ingested, skipped = result
    return {"ingested": [_track_out(t, user, None) for t in ingested], "skipped": skipped}


class UploadKeyIn(BaseModel):
    public_key_pem: str


@router.get("/devices", response_model=list[AppDeviceOut])
def my_devices(user: User = Depends(current_user), db: Session = Depends(get_db)):
    """The caller's phones and dongles, most recently seen first, with when each registered an
    upload key (null: none)."""
    return (db.query(Device).filter(Device.user_id == user.id)
            .order_by(Device.last_seen_at.desc().nulls_last(), Device.device_id).all())


@router.put("/devices/{device_id}/upload-key", status_code=204)
def register_upload_key(device_id: str, body: UploadKeyIn, user: User = Depends(current_user), db: Session = Depends(get_db)):
    """Register this phone's upload key (docs/plans/2026-11-04-reliable-uploads.md §2): the
    public half of an EC P-256 key the phone keeps in hardware. Replaces any earlier key.
    A device another user owns is refused; an unknown one is created for the caller."""
    if user.sub is None:
        raise HTTPException(status_code=403, detail="no sub")
    try:
        device_tokens.check_public_key(body.public_key_pem)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc))
    device = db.query(Device).filter(Device.device_id == device_id).first()
    if device is None:
        device = Device(device_id=device_id, display_name=device_id, source="app", user_id=user.id)
        db.add(device)
    elif device.user_id not in (None, user.id):
        raise HTTPException(status_code=403, detail="device belongs to another user")
    device.user_id = user.id
    device.upload_key = body.public_key_pem
    device.upload_key_sub = user.sub
    device.upload_key_at = datetime.now(UTC)
    db.commit()
    return Response(status_code=204)


@router.delete("/devices/{device_id}/upload-key", status_code=204)
def revoke_upload_key(device_id: str, user: User = Depends(current_user), db: Session = Depends(get_db)):
    """Forget a phone's upload key (sign-out, or a lost phone): its tokens stop working."""
    device = db.query(Device).filter(Device.device_id == device_id, Device.user_id == user.id).first()
    if device is not None:
        device.upload_key = device.upload_key_sub = device.upload_key_at = None
        db.commit()
    return Response(status_code=204)
