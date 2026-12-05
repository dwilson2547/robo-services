"""Relay for releases in private GitHub repos, so the phone app can update itself and
the dongle without a GitHub account. The token (read-only Contents) stays in the cluster.

Two kinds: the app (CANStream's release-signed APK) and the dongle firmware (its OTA
image). Each must be listed in the release's SHA256SUMS, which the phone checks.
The relay sets no compatibility policy: it passes on what each app release declares
(its compat.json asset) and the app decides what it offers.

Only full releases are offered: GitHub's "latest" and the listing skip drafts and
prereleases, and a download by version refuses them too."""

from __future__ import annotations

import json
import logging
import re
import time
from dataclasses import dataclass
from typing import Iterator

import requests

from app.config import settings

log = logging.getLogger("registry.releases")

API = "https://api.github.com"
TIMEOUT_S = 20
CACHE_S = 300  # every app asks on open; GitHub rate-limits the token
CHUNK = 64 * 1024
LIST_MAX = 100  # newest first; one page of GitHub's listing
VERSION_RE = re.compile(r"\d{1,4}\.\d{1,4}\.\d{1,4}")
SHA_RE = re.compile(r"[0-9a-f]{64}")

APP = "app"
FIRMWARE = "firmware"


class ReleaseNotFound(Exception):
    pass


class ReleasesUnavailable(Exception):
    """Not configured, or GitHub cannot be reached or refused the token."""


@dataclass(frozen=True)
class Compat:
    """What an app release reads from the dongle (its compat.json)."""
    firmware_majors: tuple[int, ...]
    firmware_min: str


@dataclass(frozen=True)
class Release:
    version: str
    notes: str
    asset_name: str
    asset_url: str  # the API url of the asset, which needs the token
    size: int
    sha256: str
    compat: Compat | None = None


def _repo(kind: str) -> str:
    return settings.app_release_repo if kind == APP else settings.firmware_release_repo


def _asset_name(kind: str, version: str) -> str:
    # the app: only the release-signed APK, since a debug build cannot update a release install
    return f"canstream-{version}-release.apk" if kind == APP else f"can-dongle-{version}-ota.bin"


_cache: dict[str, tuple[float, object]] = {}
# a parsed release, by its tag and its SHA256SUMS asset (a rebuilt release replaces that)
_parsed: dict[tuple, Release] = {}


def clear_cache() -> None:
    _cache.clear()
    _parsed.clear()


def _get(url: str, accept: str, *, stream: bool = False) -> requests.Response:
    """GET from the GitHub API with the token. An asset download redirects to
    signed storage, which is followed without the token."""
    if not settings.github_token:
        raise ReleasesUnavailable("no GitHub token configured")
    headers = {
        "Authorization": f"Bearer {settings.github_token}",
        "Accept": accept,
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "robo-registry",
    }
    try:
        resp = requests.get(url, headers=headers, timeout=TIMEOUT_S, stream=stream, allow_redirects=False)
        if resp.status_code in (301, 302, 303, 307, 308):
            resp = requests.get(resp.headers["Location"], headers={"User-Agent": "robo-registry"},
                                timeout=TIMEOUT_S, stream=stream)
    except requests.RequestException as exc:
        # the exception text can carry a signed URL: log the type only
        log.warning("GitHub request failed: %s", type(exc).__name__)
        raise ReleasesUnavailable("GitHub unreachable") from None
    if resp.status_code == 404:
        raise ReleaseNotFound(url)
    if resp.status_code != 200:
        log.warning("GitHub answered %s", resp.status_code)
        raise ReleasesUnavailable(f"GitHub answered {resp.status_code}")
    return resp


def _compat(asset: dict | None) -> Compat | None:
    """The app release's compat.json, or None when it has none or it can't be read
    (older releases): the app then treats the release as of unknown compatibility."""
    if asset is None:
        return None
    try:
        data = json.loads(_get(asset["url"], "application/octet-stream").text)
        majors = data["firmware_majors"]
        minimum = data["firmware_min"]
        if (not isinstance(majors, list) or not majors
                or not all(isinstance(m, int) and not isinstance(m, bool) and 0 <= m < 10000 for m in majors)
                or not isinstance(minimum, str) or not VERSION_RE.fullmatch(minimum)):
            raise ValueError("bad compat.json")
        return Compat(tuple(sorted(set(majors))), minimum)
    except (ValueError, KeyError, TypeError, ReleaseNotFound):
        log.warning("unreadable compat.json in %s", asset.get("url"))
        return None


def _parse(kind: str, data: dict) -> Release:
    repo = _repo(kind)
    tag = str(data.get("tag_name", ""))
    version = tag.removeprefix("v")
    if data.get("draft") or data.get("prerelease") or not VERSION_RE.fullmatch(version):
        raise ReleaseNotFound(f"{repo} {tag}: not a full release")
    assets = {a["name"]: a for a in data.get("assets", [])}
    main = assets.get(_asset_name(kind, version))
    sums = assets.get("SHA256SUMS")
    if main is None or sums is None:
        raise ReleaseNotFound(f"{repo} {tag}: no {kind} asset with SHA256SUMS")
    key = (kind, repo, tag, sums.get("id"), sums.get("updated_at"),
           main.get("id"), main.get("updated_at"), (assets.get("compat.json") or {}).get("updated_at"))
    if key in _parsed and None not in key[3:5]:
        return _parsed[key]
    sha256 = None
    for line in _get(sums["url"], "application/octet-stream").text.splitlines():
        parts = line.split()
        if len(parts) == 2 and parts[1].lstrip("*") == main["name"] and SHA_RE.fullmatch(parts[0]):
            sha256 = parts[0]
    if sha256 is None:
        raise ReleaseNotFound(f"{repo} {tag}: {main['name']} not listed in SHA256SUMS")
    compat = _compat(assets.get("compat.json")) if kind == APP else None
    release = Release(version, data.get("body") or "", main["name"], main["url"], main["size"], sha256, compat)
    _parsed[key] = release
    return release


def _cached(key: str, fetch):
    hit = _cache.get(key)
    if hit and time.monotonic() - hit[0] < CACHE_S:
        return hit[1]
    value = fetch()
    _cache[key] = (time.monotonic(), value)
    return value


def _release(kind: str, path: str) -> Release:
    repo = _repo(kind)
    return _cached(f"{kind}:{repo}/{path}", lambda: _parse(
        kind, _get(f"{API}/repos/{repo}/releases/{path}", "application/vnd.github+json").json()))


def _version_key(release: Release) -> tuple[int, ...]:
    return tuple(int(p) for p in release.version.split("."))


def _list(kind: str) -> list[Release]:
    repo = _repo(kind)

    def fetch() -> list[Release]:
        found: dict[str, Release] = {}
        for data in _get(f"{API}/repos/{repo}/releases?per_page={LIST_MAX}", "application/vnd.github+json").json():
            try:
                r = _parse(kind, data)
            except ReleaseNotFound:
                continue  # drafts, prereleases, debug-only builds
            found.setdefault(r.version, r)
        return sorted(found.values(), key=_version_key, reverse=True)

    return _cached(f"{kind}:{repo}/list", fetch)


def latest_app() -> Release:
    return _release(APP, "latest")


def app_releases() -> list[Release]:
    return _list(APP)


def app_version(version: str) -> Release:
    if not VERSION_RE.fullmatch(version):
        raise ReleaseNotFound(version)
    return _release(APP, f"tags/v{version}")


def firmware_releases() -> list[Release]:
    return _list(FIRMWARE)


def firmware_version(version: str) -> Release:
    if not VERSION_RE.fullmatch(version):
        raise ReleaseNotFound(version)
    return _release(FIRMWARE, f"tags/v{version}")


def download(release: Release) -> Iterator[bytes]:
    """The asset's bytes; raises before the first chunk if GitHub refuses."""
    resp = _get(release.asset_url, "application/octet-stream", stream=True)

    def chunks() -> Iterator[bytes]:
        with resp:
            yield from resp.iter_content(CHUNK)

    return chunks()
