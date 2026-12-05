"""Phone app and dongle updates (/api/app/releases): app releases and their APKs, and
dongle firmware releases and their OTA images, relayed from GitHub for any signed-in user."""

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import StreamingResponse
from pydantic import BaseModel

from app.auth import current_user
from app.services import releases

router = APIRouter(prefix="/app/releases", tags=["app"], dependencies=[Depends(current_user)])


class CompatOut(BaseModel):
    """The dongle firmware an app release reads: these majors, from this version up."""
    firmware_majors: list[int]
    firmware_min: str


class AppReleaseOut(BaseModel):
    version: str
    notes: str
    size: int
    sha256: str
    # null for releases published before compat.json
    compat: CompatOut | None = None


class FirmwareReleaseOut(BaseModel):
    version: str
    notes: str
    size: int
    sha256: str


def _relay(call):
    try:
        return call()
    except releases.ReleaseNotFound:
        raise HTTPException(status_code=404, detail="no such release")
    except releases.ReleasesUnavailable as exc:
        raise HTTPException(status_code=503, detail=f"releases unavailable: {exc}")


def _app_out(r: releases.Release) -> AppReleaseOut:
    compat = CompatOut(firmware_majors=list(r.compat.firmware_majors), firmware_min=r.compat.firmware_min) \
        if r.compat else None
    return AppReleaseOut(version=r.version, notes=r.notes, size=r.size, sha256=r.sha256, compat=compat)


def _stream(release: releases.Release, media_type: str) -> StreamingResponse:
    chunks = _relay(lambda: releases.download(release))
    return StreamingResponse(
        chunks,
        media_type=media_type,
        headers={"Content-Length": str(release.size),
                 "Content-Disposition": f'attachment; filename="{release.asset_name}"'},
    )


@router.get("/app/latest", response_model=AppReleaseOut)
def latest_app():
    return _app_out(_relay(releases.latest_app))


@router.get("/app", response_model=list[AppReleaseOut])
def app_releases():
    """Every full app release, newest first."""
    return [_app_out(r) for r in _relay(releases.app_releases)]


@router.get("/app/{version}/apk", response_class=StreamingResponse)
def app_apk(version: str):
    release = _relay(lambda: releases.app_version(version))
    return _stream(release, "application/vnd.android.package-archive")


@router.get("/firmware", response_model=list[FirmwareReleaseOut])
def firmware_releases():
    """Every full dongle firmware release with an OTA image, newest first."""
    return [FirmwareReleaseOut(version=r.version, notes=r.notes, size=r.size, sha256=r.sha256)
            for r in _relay(releases.firmware_releases)]


@router.get("/firmware/{version}/ota", response_class=StreamingResponse)
def firmware_ota(version: str):
    release = _relay(lambda: releases.firmware_version(version))
    return _stream(release, "application/octet-stream")
