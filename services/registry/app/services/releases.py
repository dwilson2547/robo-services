"""Relay for releases in private GitHub repos, so the phone app can update itself
without a GitHub account. The token (read-only Contents) stays in the cluster.

Only full releases are offered: GitHub's "latest" skips drafts and prereleases, and
a download by version refuses them too."""

from __future__ import annotations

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
VERSION_RE = re.compile(r"\d{1,4}\.\d{1,4}\.\d{1,4}")


class ReleaseNotFound(Exception):
    pass


class ReleasesUnavailable(Exception):
    """Not configured, or GitHub cannot be reached or refused the token."""


@dataclass(frozen=True)
class Release:
    version: str
    notes: str
    asset_name: str
    asset_url: str  # the API url of the asset, which needs the token
    size: int
    sha256: str


_cache: dict[str, tuple[float, Release]] = {}


def clear_cache() -> None:
    _cache.clear()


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


def _parse(repo: str, data: dict) -> Release:
    tag = str(data.get("tag_name", ""))
    version = tag.removeprefix("v")
    if data.get("draft") or data.get("prerelease") or not VERSION_RE.fullmatch(version):
        raise ReleaseNotFound(f"{repo} {tag}: not a full release")
    assets = {a["name"]: a for a in data.get("assets", [])}
    # only the release-signed APK: a debug build cannot update a release install
    apk = assets.get(f"canstream-{version}-release.apk")
    sums = assets.get("SHA256SUMS")
    if apk is None or sums is None:
        raise ReleaseNotFound(f"{repo} {tag}: no release APK with SHA256SUMS")
    sha256 = None
    for line in _get(sums["url"], "application/octet-stream").text.splitlines():
        parts = line.split()
        if len(parts) == 2 and parts[1].lstrip("*") == apk["name"] and re.fullmatch(r"[0-9a-f]{64}", parts[0]):
            sha256 = parts[0]
    if sha256 is None:
        raise ReleaseNotFound(f"{repo} {tag}: APK not listed in SHA256SUMS")
    return Release(version, data.get("body") or "", apk["name"], apk["url"], apk["size"], sha256)


def _release(path: str) -> Release:
    repo = settings.app_release_repo
    key = f"{repo}/{path}"
    hit = _cache.get(key)
    if hit and time.monotonic() - hit[0] < CACHE_S:
        return hit[1]
    data = _get(f"{API}/repos/{repo}/releases/{path}", "application/vnd.github+json").json()
    release = _parse(repo, data)
    _cache[key] = (time.monotonic(), release)
    return release


def latest_app() -> Release:
    return _release("latest")


def app_version(version: str) -> Release:
    if not VERSION_RE.fullmatch(version):
        raise ReleaseNotFound(version)
    return _release(f"tags/v{version}")


def download(release: Release) -> Iterator[bytes]:
    """The asset's bytes; raises before the first chunk if GitHub refuses."""
    resp = _get(release.asset_url, "application/octet-stream", stream=True)

    def chunks() -> Iterator[bytes]:
        with resp:
            yield from resp.iter_content(CHUNK)

    return chunks()
