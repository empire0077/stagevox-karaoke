import sys
from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from access import restrict_access  # noqa: E402


@pytest.fixture
def helper():
    app = FastAPI()
    calls = []

    @app.post("/work")
    async def work():
        calls.append(1)
        return {"ok": True}

    restrict_access(app)
    return TestClient(app, base_url="http://127.0.0.1:8765"), calls


@pytest.mark.parametrize(
    "origin",
    ["https://karaoke.nawapat.tech", "http://localhost:5173", "http://127.0.0.1:8080"],
)
def test_stagevox_pages_may_call(helper, origin):
    client, calls = helper
    resp = client.post("/work", headers={"Origin": origin})
    assert resp.status_code == 200
    assert resp.headers["access-control-allow-origin"] == origin
    preflight = client.options(
        "/work", headers={"Origin": origin, "Access-Control-Request-Method": "POST"}
    )
    assert preflight.status_code == 200


def test_web_server_without_origin_may_call(helper):
    client, calls = helper
    assert client.post("/work").status_code == 200


@pytest.mark.parametrize(
    "origin",
    ["https://example.com", "null", "https://karaoke.nawapat.tech.evil.com", "http://localhost.evil.com"],
)
def test_other_pages_are_stopped_before_any_work(helper, origin):
    client, calls = helper
    resp = client.post("/work", headers={"Origin": origin})
    assert resp.status_code == 403
    assert "access-control-allow-origin" not in resp.headers
    assert calls == []


def test_foreign_domain_pointed_at_this_machine_is_rejected(helper):
    client, calls = helper
    assert client.post("/work", headers={"Host": "evil.com:8765"}).status_code == 400
    assert calls == []
