"""Live analytics: every post on the account (also ones posted from a phone) with the network's own
totals, asked through the Fifofarm server and refreshed every minute or so."""

from __future__ import annotations

import time
from datetime import datetime, timezone

import httpx
import pytest
from fastapi.testclient import TestClient

from fakeengine import KEY, FakeEngine
from hub import batches, db, live, postiz, settings
from hub.main import app

H = {"X-Ultimate": "1"}
ENGINE = "https://postiz.live-test.duckdns.org"
NOW = time.time()


def iso(ts: float) -> str:
    return datetime.fromtimestamp(ts, timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")


def day(ts: float) -> str:
    return datetime.fromtimestamp(ts, timezone.utc).strftime("%Y-%m-%d")


class LiveEngine(FakeEngine):
    def __init__(self) -> None:
        super().__init__()
        self.integrations = [
            {"id": "ig9", "name": "Lena IG", "identifier": "instagram-standalone", "picture": None, "profile": "lena", "disabled": False},
            {"id": "tt9", "name": "Lena TikTok", "identifier": "tiktok", "picture": None, "profile": "lenatok", "disabled": False},
        ]
        self.ready = True
        self.live_calls: list[httpx.Request] = []

    def handle(self, request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if not path.startswith("/fifofarm-api/live/"):
            return super().handle(request)
        self.live_calls.append(request)
        if not self.ready:
            return httpx.Response(404, text="<html>Postiz page not found</html>")
        if request.headers.get("authorization") != KEY:
            return httpx.Response(401, json={"error": "That API key is not the posting engine’s."})
        account = path.rsplit("/", 1)[1]
        days = int(request.url.params.get("days", "30"))
        if account == "ig9":
            return httpx.Response(200, json={
                "network": "instagram-standalone", "days": days, "fetchedAt": iso(time.time()),
                "profile": {"followers": 5120, "following": 80, "posts": 41},
                "totals": {"views": 250000, "reach": 90000, "likes": 4000, "comments": 300, "shares": 120, "saves": 90,
                           "facebookViews": 4200},
                "daily": [{"day": day(NOW - DAY), "views": 1000}, {"day": day(NOW), "views": 249000}],
                "posts": [
                    {"id": "m1", "url": "https://www.instagram.com/reel/AAA/", "caption": "phone reel", "thumbnail": "https://cdn/m1.jpg",
                     "kind": "video", "postedAt": iso(NOW - 3600), "views": 180000, "reach": 70000, "likes": 3500, "comments": 250,
                     "shares": 100, "saves": 80, "facebookViews": 4200},
                    {"id": "m2", "url": "https://www.instagram.com/p/BBB/", "caption": "", "thumbnail": "https://cdn/m2.jpg",
                     "kind": "image", "postedAt": iso(NOW - 3 * DAY), "views": 9000, "reach": 5000, "likes": 400, "comments": 30,
                     "shares": 10, "saves": 5},
                ],
            })
        if account == "tt9":
            return httpx.Response(200, json={
                "network": "tiktok", "days": days, "fetchedAt": iso(time.time()), "dailyFromPosts": True,
                "profile": {"followers": 300, "following": 3, "posts": 12},
                "totals": {"views": 15000, "reach": None, "likes": 900, "comments": 21, "shares": 5, "saves": None},
                "daily": [],
                "posts": [
                    {"id": "7400000000000000001", "url": "https://www.tiktok.com/@lena/video/7400000000000000001?is_from_webapp=1",
                     "caption": "new", "thumbnail": None, "kind": "video", "postedAt": iso(NOW - 3600), "views": 12000,
                     "likes": 800, "comments": 20, "shares": 5},
                    {"id": "7400000000000000002", "url": None, "caption": "older", "thumbnail": None, "kind": "video",
                     "postedAt": iso(NOW - 5 * DAY), "views": 3000, "likes": 100, "comments": 1, "shares": 0},
                ],
            })
        return httpx.Response(404, json={"error": "That account is not in the posting engine."})


DAY = 86400


@pytest.fixture(scope="module")
def engine():
    fake = LiveEngine()
    postiz.set_transport(fake.transport())
    settings.save({"engineUrl": ENGINE, "engineApiKey": KEY})
    live.clear()
    yield fake
    postiz.set_transport(None)
    live.clear()


@pytest.fixture(scope="module")
def client(engine):
    with TestClient(app, base_url="http://127.0.0.1") as c:
        yield c


state: dict = {}


def test_organic_posts_and_whole_account_numbers(client, engine):
    lena = client.post("/api/models", json={"name": "Lena"}, headers=H).json()["id"]
    state["lena"] = lena
    for account in ("ig9", "tt9"):
        res = client.put(f"/api/accounts/{account}/model", json={"modelId": lena}, headers=H)
        assert res.status_code == 200, res.text
    # One reel went out from here; the network lists it too (same link): it shows once.
    batch = batches.create(lena, {"caption": "from fifofarm", "media": {"kind": "video", "previewUrl": "/p.jpg"},
                                  "items": [{"postId": "pX", "accountId": "ig9", "identifier": "instagram-standalone"}]})
    db.run("""INSERT INTO post_metrics (post_id, batch_id, account_id, identifier, status, published_at, url, views)
              VALUES ('pX', ?, 'ig9', 'instagram-standalone', 'ok', ?, 'https://instagram.com/reel/AAA', 12)""",
           (batch["id"], iso(NOW - 3600)))
    engine.posts["pX"] = {"id": "pX", "publishDate": iso(NOW - 3600), "state": "PUBLISHED", "releaseId": "rpX",
                          "releaseURL": "https://instagram.com/reel/AAA", "integration": {"id": "ig9"}}

    data = client.get(f"/api/m/{lena}/analytics", params={"days": 30}).json()
    # The network's totals for the whole account (today included), not just Fifofarm's posts.
    assert data["totals"]["views"] == 250000 + 15000
    assert data["totals"]["videos"] == 4
    assert data["lastCheckedAt"] is not None
    ids = [v["postId"] for v in data["videos"]]
    assert sorted(ids) == sorted(["live~ig9~m1", "live~ig9~m2", "live~tt9~7400000000000000001", "live~tt9~7400000000000000002"])
    reel = next(v for v in data["videos"] if v["postId"] == "live~ig9~m1")
    assert reel["views"] == 180000 and reel["fromFifofarm"] is True and reel["source"] == "live"
    assert reel["previewUrl"] == "https://cdn/m1.jpg"
    # Views it got on Facebook when Instagram shared it there: shown apart, per reel and in the totals.
    assert reel["facebookViews"] == 4200
    assert data["totals"]["facebookViews"] == 4200
    ig = next(a for a in data["accounts"] if a["id"] == "ig9")
    assert ig["live"] is True and ig["views"] == 250000 and ig["videos"] == 2
    tiles = {m["key"]: m for m in ig["network"]}
    assert tiles["followers"]["value"] == 5120 and tiles["views"]["value"] == 250000
    assert ig["facebookViews"] == 4200 and tiles["facebookViews"]["value"] == 4200
    assert next(a for a in data["accounts"] if a["id"] == "tt9")["facebookViews"] is None
    assert ig["bestPostId"] == "live~ig9~m1"
    # Views per day: Instagram's own days, plus TikTok's from today's snapshot of a new video.
    per_day = {d["day"]: d["views"] for d in data["daily"]}
    assert per_day[day(NOW)] == 249000 + 12000
    assert per_day[day(NOW - DAY)] == 1000
    # The server was asked with the posting engine's key.
    assert all(r.headers["authorization"] == KEY for r in engine.live_calls)


def test_asked_again_only_after_a_minute_or_when_checking_now(client, engine):
    lena = state["lena"]
    before = len(engine.live_calls)
    client.get(f"/api/m/{lena}/analytics", params={"days": 30})
    assert len(engine.live_calls) == before
    # "Check now" right after an answer doesn't ask again; 20 seconds later it does.
    client.post(f"/api/m/{lena}/analytics/refresh", params={"days": 30}, headers=H)
    assert len(engine.live_calls) == before
    for key, (at, payload) in list(live._cache.items()):
        live._cache[key] = (at - 20, payload)
    data = client.post(f"/api/m/{lena}/analytics/refresh", params={"days": 30}, headers=H).json()
    forced = engine.live_calls[before:]
    assert forced and all(r.url.params.get("force") == "1" for r in forced)
    assert data["totals"]["views"] == 265000


def test_one_live_post_with_its_daily_snapshots(client):
    lena = state["lena"]
    detail = client.get(f"/api/m/{lena}/analytics/videos/live~ig9~m1").json()
    assert detail["video"]["url"] == "https://www.instagram.com/reel/AAA/"
    assert {m["label"]: m["value"] for m in detail["metrics"]}["Views"] == 180000
    assert detail["history"][-1]["views"] == 180000
    assert client.get(f"/api/m/{lena}/analytics/videos/live~nope~m1").status_code == 404


def test_server_not_updated_yet_falls_back(client, engine):
    lena = state["lena"]
    engine.ready = False
    live.clear()
    data = client.get(f"/api/m/{lena}/analytics", params={"days": 7}).json()
    ig = next(a for a in data["accounts"] if a["id"] == "ig9")
    assert ig["live"] is False
    assert "server has updated" in ig["liveError"]
    # The post made from here is still there, with its own numbers.
    assert [v["postId"] for v in data["videos"] if v["accountId"] == "ig9"] == ["pX"]
    engine.ready = True
    live.clear()


def test_tiktok_views_per_day_from_daily_snapshots():
    today, yesterday = day(NOW), day(NOW - DAY)
    db.run("DELETE FROM live_posts WHERE account_id = 'snap'")
    rows = [("v1", yesterday, iso(NOW - 2 * DAY), 100), ("v1", today, iso(NOW - 2 * DAY), 350),
            ("v2", today, iso(NOW - 40 * DAY), 9000)]  # an old video first seen today: not counted as today's
    for media, d, posted, views in rows:
        db.run("INSERT INTO live_posts (account_id, media_id, day, posted_at, views) VALUES ('snap', ?, ?, ?, ?)",
               (media, d, posted, views))
    gains = live.daily_from_snapshots("snap", 7, NOW)
    assert gains[yesterday] == 100 and gains[today] == 250


def test_same_post_by_link_or_network_id():
    post = {"id": "7400000000000000001", "url": "https://www.tiktok.com/@lena/video/7400000000000000001?is_from_webapp=1"}
    assert live.same_post("https://www.tiktok.com/@lena/video/7400000000000000001", post)
    assert live.same_post("https://m.instagram.com/reel/AAA", {"id": "x", "url": "https://www.instagram.com/reel/AAA/"})
    assert not live.same_post("https://www.instagram.com/reel/ZZZ/", {"id": "m1", "url": "https://www.instagram.com/reel/AAA/"})
    assert not live.same_post(None, post)
