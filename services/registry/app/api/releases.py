"""Phone app updates (/api/app/releases): the newest app release and its APK,
relayed from GitHub for any signed-in user."""

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import StreamingResponse
from pydantic import BaseModel

from app.auth import current_user
from app.services import releases

router = APIRouter(prefix="/app/releases", tags=["app"], dependencies=[Depends(current_user)])


class AppReleaseOut(BaseModel):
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


@router.get("/app/latest", response_model=AppReleaseOut)
def latest_app():
    r = _relay(releases.latest_app)
    return AppReleaseOut(version=r.version, notes=r.notes, size=r.size, sha256=r.sha256)


@router.get("/app/{version}/apk", response_class=StreamingResponse)
def app_apk(version: str):
    release = _relay(lambda: releases.app_version(version))
    chunks = _relay(lambda: releases.download(release))
    return StreamingResponse(
        chunks,
        media_type="application/vnd.android.package-archive",
        headers={"Content-Length": str(release.size),
                 "Content-Disposition": f'attachment; filename="{release.asset_name}"'},
    )
