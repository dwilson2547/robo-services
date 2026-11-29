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
    releases.clear_cache()
    app.dependency_overrides[current_user] = lambda: object()
    yield routes, calls
    app.dependency_overrides.clear()


client = TestClient(app)
LATEST = "/api/app/releases/app/latest"
DOWNLOAD = "/api/app/releases/app/0.3.0/apk"


def test_latest_gives_version_notes_size_and_checksum(github):
    assert client.get(LATEST).json() == {"version": "0.3.0", "notes": "- better", "size": len(APK), "sha256": SHA}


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
