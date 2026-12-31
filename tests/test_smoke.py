"""
Smoke tests for Transcodarr.

Validates app startup, core API endpoints respond correctly,
and basic job creation flow. Not comprehensive — just the happy path.
"""

import json


# ── App startup ──────────────────────────────────────────────────────────────

def test_app_creates_successfully(app):
    """App has key state populated."""
    assert app is not None
    assert app.state.settings is not None
    assert app.state.worker_pool is not None


# ── UI ───────────────────────────────────────────────────────────────────────

def test_ui_home(client):
    """GET / returns the main UI page."""
    from web.app import _asset_version

    resp = client.get("/")
    assert resp.status_code == 200
    assert b"Transcodarr" in resp.content
    assert 'id="view-movies"' in resp.text and 'id="view-tv"' in resp.text
    for name in ("style.css", "ui.js"):
        version = _asset_version(name)
        assert version != "0"
        assert f'/static/{name}?v={version}"' in resp.text


# ── Health ───────────────────────────────────────────────────────────────────

def test_health(client):
    """GET /health returns ok."""
    resp = client.get("/health")
    assert resp.status_code == 200
    assert resp.json()["status"] == "ok"


# ── Status & control endpoints ───────────────────────────────────────────────

def test_api_status(client):
    """GET /api/status returns status JSON."""
    resp = client.get("/api/status")
    assert resp.status_code == 200
    data = resp.json()
    assert data["status"] in ("running", "stopped")
    assert "watch_folder" in data


def test_api_stop(client):
    """POST /api/stop returns a stopping response."""
    resp = client.post("/api/stop")
    assert resp.status_code == 200
    assert resp.json()["status"] == "stopping"
    client.app.state.set_stop_flag_fn.assert_called_once_with(True)


# ── Workers ──────────────────────────────────────────────────────────────────

def test_workers_status(client):
    """GET /api/workers/status returns pool info."""
    resp = client.get("/api/workers/status")
    assert resp.status_code == 200
    data = resp.json()
    assert data["running"] is True
    assert "manual_workers" in data


# ── Jobs ─────────────────────────────────────────────────────────────────────

def test_list_jobs_empty(client):
    """GET /api/transcode/jobs returns an empty list initially."""
    resp = client.get("/api/transcode/jobs")
    assert resp.status_code == 200
    data = resp.json()
    assert data["jobs"] == []
    assert data["count"] == 0


def test_manual_transcode_missing_path(client):
    """POST /api/transcode/manual without file_path returns 400."""
    resp = client.post(
        "/api/transcode/manual",
        json={},
    )
    assert resp.status_code == 400
    assert "file_path" in resp.json()["error"]


# ── Logs ─────────────────────────────────────────────────────────────────────

def test_logs_tail(client):
    """GET /api/logs/tail returns log payload."""
    resp = client.get("/api/logs/tail")
    assert resp.status_code == 200
    data = resp.json()
    assert "pos" in data
    assert "text" in data
