from datetime import UTC, datetime
from typing import Literal

from pydantic import BaseModel, Field, field_validator, model_validator

from app.schemas.sessions import PersonOut

MAX_FILTER_IDS = 64  # what the dongle's FILTER: command takes
MAX_CAN_ID = 0x1FFFFFFF


class MeOut(BaseModel):
    id: int
    name: str
    email: str
    sub: str

    model_config = {"from_attributes": True}


class VehicleIn(BaseModel):
    name: str = Field(min_length=1, max_length=200)
    year: int | None = Field(default=None, ge=1900, le=2100)
    make: str | None = Field(default=None, max_length=100)
    model: str | None = Field(default=None, max_length=100)
    can_filter: list[int] = Field(default_factory=list)
    # registry DBC can-decode uses for this vehicle (GET /api/app/dbcs); null = default
    dbc_id: int | None = None
    notes: str | None = None

    @field_validator("can_filter")
    @classmethod
    def _filter(cls, ids: list[int]) -> list[int]:
        if len(ids) > MAX_FILTER_IDS:
            raise ValueError(f"at most {MAX_FILTER_IDS} CAN ids")
        if any(i < 0 or i > MAX_CAN_ID for i in ids):
            raise ValueError("CAN ids must be 0..0x1FFFFFFF")
        return sorted(set(ids))


class DbcChoice(BaseModel):
    id: int
    name: str
    notes: str | None


class RoadScaleIn(BaseModel):
    """A vehicle's road scale (road.py) from `valid_from` on; a time without a zone is UTC."""

    valid_from: datetime
    scale: float = Field(ge=0.2, le=5.0)
    note: str | None = Field(default=None, max_length=500)

    @field_validator("valid_from")
    @classmethod
    def _utc(cls, t: datetime) -> datetime:
        return t if t.tzinfo is not None else t.replace(tzinfo=UTC)

    @field_validator("scale")
    @classmethod
    def _round(cls, x: float) -> float:
        return round(x, 3)


class RoadScaleOut(RoadScaleIn):
    id: int

    model_config = {"from_attributes": True}


class VehicleOut(VehicleIn):
    id: int
    created_at: datetime
    updated_at: datetime

    model_config = {"from_attributes": True}


class AppDeviceOut(BaseModel):
    """One of the caller's devices, as the website's Settings lists them."""

    device_id: str
    display_name: str
    last_seen_at: datetime | None
    # when its upload key was registered; null: it has none
    upload_key_at: datetime | None

    model_config = {"from_attributes": True}


class AppTrackOut(BaseModel):
    """A track as the phone lists it."""

    id: int
    name: str
    source: str
    center: list[float] | None  # [lat, lon]
    distance_km: float | None  # from the point asked about, if any
    has_start_line: bool
    added_by_me: bool
    geometry: dict | None
    start_line: dict | None  # GeoJSON Point, if set


class AppDiscoverIn(BaseModel):
    """Search near a point, or near a US ZIP code (geocoded by the registry)."""

    lat: float | None = None
    lon: float | None = None
    zip: str | None = None
    radius_m: int = 40_234  # 25 mi


class AppCandidateOut(BaseModel):
    index: int
    name: str
    geometry_type: str
    center: list[float] | None
    distance_km: float | None
    already_imported: bool
    geometry: dict


class AppDiscoverOut(BaseModel):
    token: str
    origin: list[float]  # [lat, lon] searched around
    origin_label: str
    candidates: list[AppCandidateOut]


class AppIngestIn(BaseModel):
    token: str
    selected_indices: list[int]


class AppIngestOut(BaseModel):
    ingested: list[AppTrackOut]
    skipped: list[dict]


def _utc(t: datetime | None) -> datetime | None:
    return t if t is None or t.tzinfo is not None else t.replace(tzinfo=UTC)


class ShareIn(BaseModel):
    """Share one of the caller's drives (`source_session`) or every drive of one of their cars
    (`vehicle_id`) with people who have signed in. `ends_at` null: until it is removed."""

    source_session: str | None = None
    vehicle_id: int | None = None
    grantee_ids: list[int] = Field(min_length=1, max_length=20)
    include_live: bool = False
    ends_at: datetime | None = None

    @field_validator("ends_at")
    @classmethod
    def _ends_utc(cls, t: datetime | None) -> datetime | None:
        return _utc(t)

    @model_validator(mode="after")
    def _one_target(self) -> "ShareIn":
        if (self.source_session is None) == (self.vehicle_id is None):
            raise ValueError("share either a drive (source_session) or a car (vehicle_id)")
        return self


class ShareUpdate(BaseModel):
    """A share's live view and end; the drive or car and the person stay as they are."""

    include_live: bool
    ends_at: datetime | None = None

    @field_validator("ends_at")
    @classmethod
    def _ends_utc(cls, t: datetime | None) -> datetime | None:
        return _utc(t)


class HiddenIn(BaseModel):
    hidden: bool


class ShareOut(BaseModel):
    """A share as its owner and the person it is for see it."""

    id: int
    kind: Literal["drive", "car"]
    source_session: str | None  # a drive share's drive
    started_at: datetime | None  # ... and when that drive started
    vehicle_id: int | None
    vehicle_name: str | None  # the car (a drive share: the drive's car, if it has one)
    owner: PersonOut
    grantee: PersonOut
    include_live: bool
    ends_at: datetime | None
    created_at: datetime
    active: bool  # not past its end
    hidden: bool  # hidden from the person's own lists
    waiting: bool  # a drive still recording, shared without live view: readable once it is over


class SharesOut(BaseModel):
    by_me: list[ShareOut]  # open shares the caller made, ended ones included
    with_me: list[ShareOut]  # active shares others made for the caller, hidden ones included


class ZoneIn(BaseModel):
    """A privacy zone: a circle of 100 m to 2 km. What it hides from others covers the circle
    and reaches further (app/services/sharing.py)."""

    name: str = Field(min_length=1, max_length=100)
    lat: float = Field(ge=-90, le=90)
    lon: float = Field(ge=-180, le=180)
    radius_m: float = Field(ge=100, le=2000)

    @field_validator("name")
    @classmethod
    def _trimmed(cls, name: str) -> str:
        if not name.strip():
            raise ValueError("give the zone a name")
        return name.strip()


class ZoneOut(ZoneIn):
    id: int
    created_at: datetime
    updated_at: datetime

    model_config = {"from_attributes": True}
