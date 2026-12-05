"""The app update relay against a stand-in GitHub (no network, no database)."""

import hashlib
import os

import pytest
import requests
from fastapi.testclient import TestClient

os.environ.setdefault("DATABASE_URL", "postgresql://unused@localhost:1/unused")

from app.auth import current_user  # noqa: E402
from app.config import settings  # noqa: E402
from app.main import app  # noqa: E402
from app.services import releases  # noqa: E402

APK = os.urandom(200_000)
SHA = hashlib.sha256(APK).hexdigest()
STORAGE = "https://storage.example/signed"
REPO = "owner/app"
FW_REPO = "owner/firmware"
OTA = os.urandom(50_000)
OTA_SHA = hashlib.sha256(OTA).hexdigest()


def release(version="0.3.0", prerelease=False, assets=("apk", "sums")):
    found = {"apk": {"name": f"canstream-{version}-release.apk", "url": f"{releases.API}/assets/1", "size": len(APK)},
             "sums": {"name": "SHA256SUMS", "url": f"{releases.API}/assets/2", "size": 1}}
    return {"tag_name": f"v{version}", "body": "- better", "draft": False, "prerelease": prerelease,
            "assets": [found[a] for a in assets]}


class Reply:
    def __init__(self, status=200, content=b"", data=None, headers=None):
        self.status_code, self.content, self._data, self.headers = status, content, data, headers or {}
        self.text = content.decode(errors="replace")

    def json(self):
        return self._data

    def iter_content(self, size):
        return (self.content[i:i + size] for i in range(0, len(self.content), size))

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        pass


@pytest.fixture
def github(monkeypatch):
    calls = []
    routes = {
        f"{releases.API}/repos/{REPO}/releases/latest": Reply(data=release()),
        f"{releases.API}/repos/{REPO}/releases/tags/v0.3.0": Reply(data=release()),
        f"{releases.API}/assets/1": Reply(302, headers={"Location": STORAGE}),
        f"{releases.API}/assets/2": Reply(content=f"{'0' * 64}  other\n{SHA}  canstream-0.3.0-release.apk\n".encode()),
        STORAGE: Reply(content=APK),
    }

    def get(url, headers, **kwargs):
        calls.append((url, headers))
        return routes.get(url, Reply(404))

    monkeypatch.setattr(releases.requests, "get", get)
    monkeypatch.setattr(settings, "github_token", "test-token")
    monkeypatch.setattr(settings, "app_release_repo", REPO)
    monkeypatch.setattr(settings, "firmware_release_repo", FW_REPO)
    releases.clear_cache()
    app.dependency_overrides[current_user] = lambda: object()
    yield routes, calls
    app.dependency_overrides.clear()


client = TestClient(app)
LATEST = "/api/app/releases/app/latest"
DOWNLOAD = "/api/app/releases/app/0.3.0/apk"


def test_latest_gives_version_notes_size_and_checksum(github):
    assert client.get(LATEST).json() == {"version": "0.3.0", "notes": "- better", "size": len(APK), "sha256": SHA,
                                         "compat": None}


def test_download_is_the_apk_and_the_token_never_leaves_the_github_api(github):
    _, calls = github
    got = client.get(DOWNLOAD)
    assert got.status_code == 200 and got.content == APK
    assert got.headers["content-length"] == str(len(APK))
    for url, headers in calls:
        assert ("Authorization" in headers) == url.startswith(releases.API + "/")
    assert any(url == STORAGE for url, _ in calls)


def test_metadata_is_cached(github):
    _, calls = github
    client.get(LATEST)
    n = len(calls)
    client.get(LATEST)
    assert len(calls) == n


@pytest.mark.parametrize("data", [release(prerelease=True), release(assets=("sums",)), release(assets=("apk",)),
                                  release(version="0.3.0-rc1")])
def test_only_full_releases_with_a_checked_release_apk_are_offered(github, data):
    routes, _ = github
    routes[f"{releases.API}/repos/{REPO}/releases/latest"] = Reply(data=data)
    assert client.get(LATEST).status_code == 404


@pytest.mark.parametrize("version", ["9.9.9", "latest", "0.3.0%3Fx"])
def test_unknown_or_malformed_version_is_404(github, version):
    assert client.get(f"/api/app/releases/app/{version}/apk").status_code == 404


def test_no_token_or_refused_token_is_503(github, monkeypatch):
    routes, _ = github
    routes[f"{releases.API}/repos/{REPO}/releases/latest"] = Reply(401)
    assert client.get(LATEST).status_code == 503
    monkeypatch.setattr(settings, "github_token", "")
    assert client.get(LATEST).status_code == 503


def test_github_unreachable_is_503_without_leaking_urls(github, monkeypatch):
    def boom(*a, **k):
        raise requests.ConnectionError("https://storage.example/signed?sig=secret")

    monkeypatch.setattr(releases.requests, "get", boom)
    got = client.get(LATEST)
    assert got.status_code == 503 and "sig=" not in got.text


def test_sign_in_is_required(github):
    app.dependency_overrides.clear()
    assert client.get(LATEST).status_code == 401
    assert client.get(DOWNLOAD).status_code == 401


# --- listings, compat.json and firmware ---------------------------------------------------

def app_release(version, n, compat=True):
    """An app release whose assets are numbered from n; with compat.json unless told not to."""
    assets = [{"name": f"canstream-{version}-release.apk", "url": f"{releases.API}/assets/{n}", "size": len(APK)},
              {"name": "SHA256SUMS", "url": f"{releases.API}/assets/{n + 1}", "size": 1, "id": n + 1,
               "updated_at": "2026-12-01T00:00:00Z"}]
    if compat:
        assets.append({"name": "compat.json", "url": f"{releases.API}/assets/{n + 2}", "size": 1})
    return {"tag_name": f"v{version}", "body": f"- {version}", "draft": False, "prerelease": False, "assets": assets}


def firmware_release(version, n, prerelease=False):
    return {"tag_name": f"v{version}", "body": f"fw {version}", "draft": False, "prerelease": prerelease,
            "assets": [{"name": f"can-dongle-{version}-ota.bin", "url": f"{releases.API}/assets/{n}", "size": len(OTA)},
                       {"name": f"can-dongle-{version}-merged.bin", "url": f"{releases.API}/assets/{n + 9}", "size": 9},
                       {"name": "SHA256SUMS", "url": f"{releases.API}/assets/{n + 1}", "size": 1, "id": n + 1,
                        "updated_at": "2026-12-01T00:00:00Z"}]}


@pytest.fixture
def listings(github):
    routes, calls = github
    routes[f"{releases.API}/repos/{REPO}/releases?per_page={releases.LIST_MAX}"] = Reply(data=[
        app_release("0.4.4", 10), app_release("0.10.0", 20), app_release("0.4.2", 30, compat=False),
        release(version="0.5.0", prerelease=True)])
    for n, version, compat in [(10, "0.4.4", b'{"firmware_majors": [1], "firmware_min": "1.8.1"}'),
                               (20, "0.10.0", b'{"firmware_majors": [2, 1], "firmware_min": "1.9.2"}')]:
        routes[f"{releases.API}/assets/{n + 1}"] = Reply(content=f"{SHA}  canstream-{version}-release.apk\n".encode())
        routes[f"{releases.API}/assets/{n + 2}"] = Reply(content=compat)
    routes[f"{releases.API}/assets/31"] = Reply(content=f"{SHA}  canstream-0.4.2-release.apk\n".encode())
    routes[f"{releases.API}/repos/{FW_REPO}/releases?per_page={releases.LIST_MAX}"] = Reply(data=[
        firmware_release("1.9.2", 100), firmware_release("1.10.0", 200, prerelease=True), firmware_release("1.8.1", 300)])
    for n, version in [(100, "1.9.2"), (300, "1.8.1")]:
        routes[f"{releases.API}/assets/{n}"] = Reply(302, headers={"Location": STORAGE + "/ota"})
        routes[f"{releases.API}/assets/{n + 1}"] = Reply(
            content=f"{'1' * 64}  can-dongle-{version}-merged.bin\n{OTA_SHA}  can-dongle-{version}-ota.bin\n".encode())
    routes[f"{releases.API}/repos/{FW_REPO}/releases/tags/v1.9.2"] = Reply(data=firmware_release("1.9.2", 100))
    routes[STORAGE + "/ota"] = Reply(content=OTA)
    return routes, calls


def test_app_listing_is_newest_first_with_each_release_compat(listings):
    got = client.get("/api/app/releases/app").json()
    assert [r["version"] for r in got] == ["0.10.0", "0.4.4", "0.4.2"]  # numeric order, prerelease left out
    assert got[0]["compat"] == {"firmware_majors": [1, 2], "firmware_min": "1.9.2"}
    assert got[1]["compat"] == {"firmware_majors": [1], "firmware_min": "1.8.1"}
    assert got[2]["compat"] is None  # published before compat.json


@pytest.mark.parametrize("content", [b"not json", b'{"firmware_majors": [], "firmware_min": "1.8.1"}',
                                     b'{"firmware_majors": [1], "firmware_min": "1.8"}',
                                     b'{"firmware_majors": [true], "firmware_min": "1.8.1"}', b"[1]"])
def test_unreadable_compat_reads_as_unknown_not_as_an_error(listings, content):
    routes, _ = listings
    routes[f"{releases.API}/assets/12"] = Reply(content=content)
    got = client.get("/api/app/releases/app").json()
    assert next(r for r in got if r["version"] == "0.4.4")["compat"] is None


def test_firmware_listing_gives_the_ota_image_checksum(listings):
    got = client.get("/api/app/releases/firmware").json()
    assert got == [{"version": "1.9.2", "notes": "fw 1.9.2", "size": len(OTA), "sha256": OTA_SHA},
                   {"version": "1.8.1", "notes": "fw 1.8.1", "size": len(OTA), "sha256": OTA_SHA}]


def test_firmware_download_is_the_ota_image(listings):
    got = client.get("/api/app/releases/firmware/1.9.2/ota")
    assert got.status_code == 200 and got.content == OTA
    assert got.headers["content-length"] == str(len(OTA))
    assert "can-dongle-1.9.2-ota.bin" in got.headers["content-disposition"]


@pytest.mark.parametrize("version", ["9.9.9", "latest", "1.9"])
def test_unknown_firmware_is_404(listings, version):
    assert client.get(f"/api/app/releases/firmware/{version}/ota").status_code == 404


def test_listings_are_cached_and_parsed_releases_reused(listings):
    _, calls = listings
    client.get("/api/app/releases/firmware")
    n = len(calls)
    client.get("/api/app/releases/firmware")
    assert len(calls) == n
    releases._cache.clear()  # listing expired: only the listing is fetched again
    client.get("/api/app/releases/firmware")
    assert len(calls) == n + 1


def test_listings_need_sign_in(listings):
    app.dependency_overrides.clear()
    for path in ["/api/app/releases/app", "/api/app/releases/firmware", "/api/app/releases/firmware/1.9.2/ota"]:
        assert client.get(path).status_code == 401
