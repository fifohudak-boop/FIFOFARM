"""Live numbers for each account, straight from the network: every post on the account (also the ones
posted from a phone), today's views included. Your Fifofarm server asks the networks with the logins it
keeps; this side keeps a copy for a minute or so and one snapshot per day for the charts.
"""

from __future__ import annotations

import asyncio
import logging
import re
import time
from datetime import datetime, timezone
from typing import Any
from urllib.parse import quote, urlsplit

import httpx

from . import accounts as account_store
from . import db, postiz, settings

log = logging.getLogger("ultimate.live")

LIVE_NETWORKS = {"instagram-standalone", "instagram", "facebook", "threads", "tiktok"}
FRESH_S = 75          # the Analytics page refreshes every minute: new numbers every minute or so
FORCE_MIN_S = 15      # "Check now" twice in a row asks only once
ERROR_S = 30          # a failed answer is asked again after this
BACKGROUND_S = 30 * 60
DAY = 86400

NOT_READY = "Live numbers start once your Fifofarm server has updated (it does so by itself within a few minutes)."

_cache: dict[tuple[str, int], tuple[float, dict]] = {}
_running: dict[tuple[str, int], asyncio.Task] = {}


def day_of(ts: float) -> str:
    return datetime.fromtimestamp(ts, timezone.utc).strftime("%Y-%m-%d")


def is_live(payload: Any) -> bool:
    return isinstance(payload, dict) and "error" not in payload and isinstance(payload.get("posts"), list)


def clear() -> None:
    _cache.clear()
    _running.clear()


def _endpoint(account_id: str, days: int, force: bool) -> str:
    root = postiz.root_url()
    # A posting engine on this computer (http://localhost:4007): Fifofarm's server listens on :3000.
    root = re.sub(r"^(https?://(?:localhost|127\.0\.0\.1)):4007$", r"\1:3000", root)
    url = f"{root}/fifofarm-api/live/{quote(account_id, safe='')}?days={days}"
    return url + ("&force=1" if force else "")


async def _ask(account_id: str, days: int, force: bool) -> dict:
    s = settings.get()
    if not s["engineUrl"].strip() or not s["engineApiKey"].strip():
        return {"error": "Connect your posting engine first (Settings → Posting engine)."}
    try:
        async with postiz._client(60) as client:  # noqa: SLF001 - same transport as the engine (tests swap it)
            resp = await client.get(_endpoint(account_id, days, force), headers={"Authorization": s["engineApiKey"]})
    except httpx.TimeoutException:
        return {"error": "Your Fifofarm server didn't answer in time."}
    except httpx.HTTPError as exc:
        return {"error": f"Can't reach your Fifofarm server ({type(exc).__name__})."}
    try:
        body = resp.json() if resp.content else None
    except ValueError:
        body = None
    if resp.status_code >= 400 or not isinstance(body, dict):
        if not isinstance(body, dict) or "error" not in body:
            # The route doesn't exist yet: the server hasn't taken this update.
            return {"error": NOT_READY, "notReady": True}
        return {"error": str(body["error"])[:300], "status": resp.status_code}
    return body


def _record(account_id: str, payload: dict, now: float) -> None:
    today = day_of(now)
    with db.tx() as c:
        for p in payload.get("posts") or []:
            if not p.get("id"):
                continue
            c.execute("""INSERT INTO live_posts (account_id, media_id, day, posted_at, views, likes, comments, shares,
                                                  saves, reach) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                         ON CONFLICT(account_id, media_id, day) DO UPDATE SET posted_at = excluded.posted_at,
                           views = excluded.views, likes = excluded.likes, comments = excluded.comments,
                           shares = excluded.shares, saves = excluded.saves, reach = excluded.reach""",
                      (account_id, str(p["id"]), today, p.get("postedAt"), p.get("views"), p.get("likes"),
                       p.get("comments"), p.get("shares"), p.get("saves"), p.get("reach")))
        followers = (payload.get("profile") or {}).get("followers")
        c.execute("""INSERT INTO live_accounts (account_id, day, followers) VALUES (?, ?, ?)
                     ON CONFLICT(account_id, day) DO UPDATE SET followers = COALESCE(excluded.followers, followers)""",
                  (account_id, today, followers))
        for d in payload.get("daily") or []:
            if d.get("views") is None or not d.get("day"):
                continue
            c.execute("""INSERT INTO live_accounts (account_id, day, views) VALUES (?, ?, ?)
                         ON CONFLICT(account_id, day) DO UPDATE SET views = excluded.views""",
                      (account_id, d["day"], d["views"]))


async def fetch(account: dict, days: int, *, force: bool = False, now: float | None = None) -> dict:
    """This account's live numbers for the last `days` days (cached for a minute or so)."""
    if account.get("identifier") not in LIVE_NETWORKS:
        return {"error": "unsupported", "unsupported": True}
    key = (account["id"], days)
    clock = time.time() if now is None else now
    hit = _cache.get(key)
    if hit:
        age = clock - hit[0]
        limit = ERROR_S if not is_live(hit[1]) else FORCE_MIN_S if force else FRESH_S
        if age < limit:
            return hit[1]
    task = _running.get(key)
    if task is None or task.done():
        async def run() -> dict:
            payload = await _ask(account["id"], days, force)
            if is_live(payload):
                try:
                    _record(account["id"], payload, clock)
                except Exception as exc:  # noqa: BLE001 - numbers still show without the snapshot
                    log.warning("Couldn't keep the live snapshot: %s", exc)
            _cache[key] = (clock, payload)
            return payload
        task = asyncio.create_task(run())
        _running[key] = task
    return await asyncio.shield(task)


async def fetch_many(accounts: list[dict], days: int, *, force: bool = False, wait_s: float = 40) -> dict[str, dict]:
    """Live numbers of several accounts at once. Slow ones keep their last answer, if any."""
    wanted = [a for a in accounts if a.get("identifier") in LIVE_NETWORKS and not a.get("disabled")]
    if not wanted:
        return {}
    tasks = {a["id"]: asyncio.ensure_future(fetch(a, days, force=force)) for a in wanted}
    done, _ = await asyncio.wait(tasks.values(), timeout=wait_s)
    out: dict[str, dict] = {}
    for account_id, task in tasks.items():
        if task in done and not task.cancelled() and task.exception() is None:
            out[account_id] = task.result()
        elif (account_id, days) in _cache:
            out[account_id] = _cache[(account_id, days)][1]
        else:
            out[account_id] = {"error": "Still asking the network — this takes a moment the first time."}
    return out


async def refresh_owned(accounts: list[dict] | None = None) -> None:
    """Background: every half hour, a snapshot of every model's accounts (for charts and follower growth)."""
    listed = accounts if accounts is not None else await postiz.list_integrations()
    owned = account_store.persona_map()
    mine = [a for a in listed if a.get("id") in owned]
    hit_ages = {a["id"]: time.time() - _cache.get((a["id"], 30), (0, None))[0] for a in mine}
    due = [a for a in mine if hit_ages[a["id"]] > BACKGROUND_S]
    if due:
        await fetch_many(due, 30, wait_s=120)


def cached_post(account_id: str, media_id: str) -> dict | None:
    """The newest copy of one live post this app has (any period)."""
    best: tuple[float, dict] | None = None
    for (acc, _days), (at, payload) in _cache.items():
        if acc != account_id or not is_live(payload):
            continue
        for p in payload["posts"]:
            if str(p.get("id")) == media_id and (best is None or at > best[0]):
                best = (at, {**p, "fetchedAt": payload.get("fetchedAt")})
    return best[1] if best else None


# ---------------------------------------------------------------- reading the snapshots

def post_history(account_id: str, media_id: str) -> list[dict]:
    return db.rows("SELECT day, views, likes, comments, shares, saves, reach FROM live_posts "
                   "WHERE account_id = ? AND media_id = ? ORDER BY day", (account_id, media_id))


def last_snapshot(account_id: str, media_id: str) -> dict | None:
    return db.row("SELECT * FROM live_posts WHERE account_id = ? AND media_id = ? ORDER BY day DESC LIMIT 1",
                  (account_id, media_id))


def followers_points(account_id: str, since_day: str) -> list[dict]:
    return [{"day": r["day"], "value": r["followers"]} for r in db.rows(
        "SELECT day, followers FROM live_accounts WHERE account_id = ? AND day >= ? AND followers IS NOT NULL "
        "ORDER BY day", (account_id, since_day))]


def daily_from_snapshots(account_id: str, days: int, now: float) -> dict[str, int]:
    """Views gained per day, from the daily post snapshots (networks without account views per day)."""
    out = {day_of(now - i * DAY): 0 for i in range(days - 1, -1, -1)}
    rows = db.rows("SELECT media_id, day, posted_at, views FROM live_posts WHERE account_id = ? "
                   "ORDER BY media_id, day", (account_id,))
    current, previous = None, None
    for r in rows:
        if r["media_id"] != current:
            current, previous = r["media_id"], None
        if r["views"] is None:
            continue
        if previous is None:
            # First time this app saw the post: count its views only if it was new then.
            posted = r["posted_at"] or ""
            gained = r["views"] if posted[:10] and _days_between(posted[:10], r["day"]) <= 2 else 0
        else:
            gained = max(0, r["views"] - previous)
        previous = r["views"]
        if r["day"] in out:
            out[r["day"]] += gained
    return out


def _days_between(a: str, b: str) -> int:
    try:
        da = datetime.strptime(a, "%Y-%m-%d")
        dbb = datetime.strptime(b, "%Y-%m-%d")
    except ValueError:
        return 99
    return abs((dbb - da).days)


def same_post(fifofarm_url: str | None, live_post: dict) -> bool:
    """Is this Fifofarm post the same one the network lists? (by link, or the network's id in the link)"""
    if not fifofarm_url:
        return False
    a = _clean(fifofarm_url)
    b = _clean(live_post.get("url"))
    if a and b and a == b:
        return True
    media_id = str(live_post.get("id") or "")
    return bool(media_id) and len(media_id) > 5 and media_id in fifofarm_url


def _clean(url: str | None) -> str:
    if not url:
        return ""
    parts = urlsplit(url.strip())
    host = parts.netloc.lower().removeprefix("www.").removeprefix("m.")
    return f"{host}{parts.path.rstrip('/')}"
