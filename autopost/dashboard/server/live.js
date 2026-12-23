// Live numbers straight from each network, for every post on the account — also the ones posted
// from a phone, not only through Fifofarm. Each network is asked with the login Postiz saved for
// the account (read from Postiz's database; the token never leaves this server). Answers are kept
// for a minute or two so a dashboard refreshing every minute doesn't run into rate limits.
import { POSTIZ_INTERNAL_URL } from './config.js';

const DAY = 864e5;
const GRAPH = 'v25.0';
const MAX_POSTS = 60;
const RESULT_TTL = 90_000;
const FORCE_MIN_AGE = 15_000;

export const LIVE_NETWORKS = new Set(['instagram-standalone', 'instagram', 'facebook', 'threads', 'tiktok']);

export class LiveError extends Error {
  constructor(message, status = 502, { tokenProblem = false } = {}) {
    super(message);
    this.status = status;
    this.tokenProblem = tokenProblem;
  }
}

// ---------------------------------------------------------------- Postiz database

let pool = null;
async function sql(text, params) {
  if (!process.env.POSTIZ_DATABASE_URL) {
    throw new LiveError('Live numbers need the latest server update (no database address yet).', 503);
  }
  if (!pool) {
    const { default: pg } = await import('pg');
    pool = new pg.Pool({ connectionString: process.env.POSTIZ_DATABASE_URL, max: 3, idleTimeoutMillis: 30_000 });
  }
  return (await pool.query(text, params)).rows;
}

const postgresStore = {
  async orgForKey(key) {
    const rows = await sql('SELECT id, "apiKey" FROM "Organization" WHERE "apiKey" = $1 AND "deletedAt" IS NULL LIMIT 1', [key]);
    return rows[0] ? { id: rows[0].id, apiKey: rows[0].apiKey } : null;
  },
  async integration(orgId, id) {
    const rows = await sql(
      `SELECT id, "internalId", "providerIdentifier", token, "tokenExpiration", disabled, "refreshNeeded",
              "inBetweenSteps", "deletedAt", name
         FROM "Integration" WHERE id = $1 AND "organizationId" = $2 LIMIT 1`,
      [id, orgId]
    );
    return rows[0] ?? null;
  },
};

let store = postgresStore;
let http = (url, init) => fetch(url, init);

// Tests swap in a fake database and a fake internet.
export function useFakes({ store: s, fetch: f } = {}) {
  store = s ?? postgresStore;
  http = f ?? ((url, init) => fetch(url, init));
  clearCaches();
}

// ---------------------------------------------------------------- small helpers

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const sum = (list) => {
  const known = list.filter((v) => v !== null && v !== undefined);
  return known.length ? known.reduce((a, b) => a + b, 0) : null;
};
const unix = (ms) => Math.floor(ms / 1000);
const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
const startOfDay = (ms) => Math.floor(ms / DAY) * DAY;
// Meta's daily values end at the next morning (Pacific): the day they count is the one before.
const metaDay = (endTime) => dayOf(Date.parse(endTime) - 12 * 3600e3);

async function getJson(url, init = {}) {
  let res;
  try {
    res = await http(url, { ...init, signal: AbortSignal.timeout(20_000) });
  } catch (err) {
    const reason = err.name === 'TimeoutError' ? 'timed out' : err.cause?.code || err.message;
    throw new LiveError(`Couldn't reach the network (${reason}).`, 502);
  }
  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  const graphError = body?.error && typeof body.error === 'object' && body.error.message ? body.error : null;
  const tiktokError = body?.error?.code && body.error.code !== 'ok' ? body.error : null;
  if (!res.ok || graphError || tiktokError) {
    const err = graphError || tiktokError || {};
    // Meta: 190/102 = "this login expired or was revoked". TikTok names its errors (and answers 401
    // for missing permissions too): only access_token_* means the login itself.
    const tokenProblem =
      typeof err.code === 'string' ? /access_token/i.test(err.code) : res.status === 401 || err.code === 190 || err.code === 102;
    const message = String(err.message || `The network answered HTTP ${res.status}.`).slice(0, 300);
    throw new LiveError(message, 502, { tokenProblem });
  }
  return body;
}

// Runs fn over items, a few at a time.
async function pool4(items, fn, size = 4) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(size, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i], i);
      }
    })
  );
  return out;
}

// Numbers of one post, kept a while so each refresh doesn't re-ask for every old post.
const postCache = new Map();
function postTtl(postedMs, now) {
  const age = now - postedMs;
  if (age < 3 * DAY) return 4 * 60_000;
  if (age < 30 * DAY) return 20 * 60_000;
  return 2 * 3600e3;
}
async function cachedPost(key, postedMs, now, load) {
  const hit = postCache.get(key);
  if (hit && now - hit.at < postTtl(postedMs, now)) return hit.value;
  const value = await load();
  postCache.set(key, { at: now, value });
  return value;
}

// Daily numbers of days that are over (and settled) don't change: kept for good.
const dayCache = new Map();

export function clearCaches() {
  fbNotes.clear();
  postCache.clear();
  dayCache.clear();
  results.clear();
  running.clear();
}

// ---------------------------------------------------------------- Instagram

function insightValue(entry) {
  if (!entry) return null;
  if (entry.total_value && entry.total_value.value !== undefined) return num(entry.total_value.value);
  if (Array.isArray(entry.values) && entry.values.length) return num(entry.values[0].value);
  return null;
}

function byName(data) {
  const out = {};
  for (const e of Array.isArray(data) ? data : []) out[e.name] = insightValue(e);
  return out;
}

// Views a post got on Facebook, when Instagram shared it there. Instagram refuses for posts that
// weren't; it is asked in the ways Instagram offers, and what it answered is kept for the owner.
const FB_VIEW_ASKS = [
  ['facebook_views', (v) => v],
  ['crossposted_views', (v, igViews) => (igViews == null ? null : Math.max(0, v - igViews))],
  ['total_views', (v, igViews) => (igViews == null ? null : Math.max(0, v - igViews))],
];
const fbNotes = new Map();
async function askFacebookViews(mediaId, igViews, insightsUrl, integrationId) {
  const tried = {};
  let found = null;
  for (const [metric, toFacebook] of FB_VIEW_ASKS) {
    try {
      const value = byName((await getJson(insightsUrl({ metric }))).data)[metric];
      tried[metric] = value ?? 'no number';
      if (value != null) {
        found = toFacebook(value, igViews);
        break;
      }
    } catch (err) {
      if (err.tokenProblem) throw err;
      tried[metric] = `refused: ${err.message}`;
    }
  }
  const notes = fbNotes.get(integrationId) ?? [];
  fbNotes.set(integrationId, [{ mediaId, at: new Date().toISOString(), tried }, ...notes.filter((n) => n.mediaId !== mediaId)].slice(0, 20));
  return found;
}

// What Instagram answered when asked for Facebook views (no tokens), for the owner to check.
export function facebookViewNotes() {
  return Object.fromEntries(fbNotes);
}

const IG_POST_METRICS = [
  ['views', 'reach', 'saved', 'likes', 'comments', 'shares'],
  ['reach', 'saved', 'likes', 'comments', 'shares'],
];

async function instagram(intg, { since, now }) {
  const host = intg.providerIdentifier === 'instagram-standalone' ? 'graph.instagram.com' : 'graph.facebook.com';
  const token = String(intg.token).split('___')[0];
  const id = intg.internalId;
  const url = (path, params = {}) =>
    `https://${host}/${GRAPH}/${path}?${new URLSearchParams({ ...params, access_token: token })}`;

  const profile = await getJson(url(id, { fields: 'followers_count,follows_count,media_count' }));

  // Whole-account totals, today included. Instagram answers up to 30 days at a time.
  const totals = { views: null, reach: null, likes: null, comments: null, shares: null, saves: null, replies: null };
  const windows = [];
  for (let end = now; end > since; end -= 30 * DAY) windows.push([Math.max(since, end - 30 * DAY), end]);
  const additive = ['views', 'likes', 'comments', 'shares', 'saves', 'replies'];
  const parts = await pool4(windows, async ([from, to]) => {
    const ask = (metrics) =>
      getJson(url(`${id}/insights`, {
        metric: metrics.join(','),
        metric_type: 'total_value',
        period: 'day',
        since: String(unix(from)),
        until: String(unix(to)),
      }));
    try {
      return byName((await ask([...additive, ...(windows.length === 1 ? ['reach'] : [])])).data);
    } catch (err) {
      if (err.tokenProblem) throw err;
      return byName((await ask(['views', 'likes', 'comments', 'shares', 'saves'])).data);
    }
  });
  for (const key of additive) totals[key] = sum(parts.map((p) => p[key] ?? null));
  if (windows.length === 1) totals.reach = parts[0].reach ?? null;

  // Views per day: one question per day; finished days are remembered.
  const days = [];
  for (let d = startOfDay(since); d <= now; d += DAY) days.push(d);
  const daily = await pool4(days, async (d) => {
    const day = dayOf(d);
    const key = `${intg.id}:views:${day}`;
    const settled = d < startOfDay(now) - 2 * DAY;
    if (settled && dayCache.has(key)) return { day, views: dayCache.get(key) };
    const to = Math.min(d + DAY, now);
    if (to - d < 60_000) return { day, views: 0 };
    try {
      const res = await getJson(url(`${id}/insights`, {
        metric: 'views',
        metric_type: 'total_value',
        period: 'day',
        since: String(unix(d)),
        until: String(unix(to)),
      }));
      const views = byName(res.data).views ?? 0;
      if (settled) dayCache.set(key, views);
      return { day, views };
    } catch (err) {
      if (err.tokenProblem) throw err;
      return { day, views: null };
    }
  });

  // Every post of the period, newest first.
  const media = [];
  let next = url(`${id}/media`, {
    fields: 'id,caption,media_type,media_product_type,permalink,thumbnail_url,media_url,timestamp,like_count,comments_count',
    limit: '50',
  });
  while (next && media.length < MAX_POSTS) {
    const page = await getJson(next);
    let older = false;
    for (const m of page.data ?? []) {
      if (Date.parse(m.timestamp) < since) {
        older = true;
        break;
      }
      media.push(m);
    }
    next = older ? null : page.paging?.next ?? null;
  }
  const posts = await pool4(media.slice(0, MAX_POSTS), async (m) => {
    const posted = Date.parse(m.timestamp);
    const numbers = await cachedPost(`ig:${m.id}`, posted, now, async () => {
      let found = {};
      for (const metrics of IG_POST_METRICS) {
        try {
          found = byName((await getJson(url(`${m.id}/insights`, { metric: metrics.join(',') }))).data);
          break;
        } catch (err) {
          if (err.tokenProblem) throw err;
        }
      }
      found.facebook_views = await askFacebookViews(m.id, found.views, (params) => url(`${m.id}/insights`, params), intg.id);
      return found;
    });
    const kind = m.media_type === 'CAROUSEL_ALBUM' ? 'carousel' : m.media_type === 'VIDEO' ? 'video' : 'image';
    // Like Instagram's own grid: a reel shared to Facebook counts its views on both.
    const facebookViews = numbers.facebook_views ?? null;
    const views = facebookViews == null ? numbers.views ?? null : (numbers.views ?? 0) + facebookViews;
    return {
      id: m.id,
      url: m.permalink ?? null,
      caption: m.caption ?? '',
      thumbnail: m.thumbnail_url ?? (m.media_type === 'VIDEO' ? null : m.media_url) ?? null,
      kind: m.media_product_type === 'REELS' ? 'video' : kind,
      postedAt: new Date(posted).toISOString(),
      views,
      reach: numbers.reach ?? null,
      likes: numbers.likes ?? num(m.like_count),
      comments: numbers.comments ?? num(m.comments_count),
      shares: numbers.shares ?? null,
      saves: numbers.saved ?? null,
      facebookViews,
    };
  });
  totals.facebookViews = sum(posts.map((p) => p.facebookViews));
  if (totals.facebookViews != null) totals.views = (totals.views ?? 0) + totals.facebookViews;

  return {
    profile: {
      followers: num(profile.followers_count),
      following: num(profile.follows_count),
      posts: num(profile.media_count),
    },
    totals,
    daily,
    posts,
  };
}

// ---------------------------------------------------------------- Facebook Page

async function facebook(intg, { since, now }) {
  const id = intg.internalId;
  const url = (path, params = {}) =>
    `https://graph.facebook.com/${GRAPH}/${path}?${new URLSearchParams({ ...params, access_token: intg.token })}`;

  const profile = await getJson(url(id, { fields: 'followers_count,fan_count' }));

  let daily = [];
  try {
    const res = await getJson(url(`${id}/insights`, {
      metric: 'page_media_view',
      period: 'day',
      since: String(unix(since)),
      until: String(unix(now)),
    }));
    const values = (res.data ?? []).find((d) => d.name === 'page_media_view')?.values ?? [];
    daily = values.map((v) => ({ day: metaDay(v.end_time), views: num(v.value) ?? 0 }));
  } catch (err) {
    if (err.tokenProblem) throw err;
  }

  const list = [];
  let next = url(`${id}/published_posts`, {
    fields:
      'id,message,created_time,permalink_url,full_picture,reactions.summary(total_count).limit(0),comments.summary(total_count).limit(0),shares',
    since: String(unix(since)),
    limit: '50',
  });
  while (next && list.length < MAX_POSTS) {
    const page = await getJson(next);
    list.push(...(page.data ?? []));
    next = page.paging?.next ?? null;
  }
  const posts = await pool4(list.slice(0, MAX_POSTS), async (p) => {
    const posted = Date.parse(p.created_time);
    const numbers = await cachedPost(`fb:${p.id}`, posted, now, async () => {
      try {
        return byName(
          (await getJson(url(`${p.id}/insights`, { metric: 'post_media_view,post_total_media_view_unique' }))).data
        );
      } catch (err) {
        if (err.tokenProblem) throw err;
        return {};
      }
    });
    return {
      id: p.id,
      url: p.permalink_url ?? null,
      caption: p.message ?? '',
      thumbnail: p.full_picture ?? null,
      kind: p.full_picture ? 'image' : 'text',
      postedAt: new Date(posted).toISOString(),
      views: numbers.post_media_view ?? null,
      reach: numbers.post_total_media_view_unique ?? null,
      likes: num(p.reactions?.summary?.total_count),
      comments: num(p.comments?.summary?.total_count),
      shares: num(p.shares?.count) ?? 0,
      saves: null,
    };
  });

  const inPeriod = posts.filter((p) => Date.parse(p.postedAt) >= since);
  return {
    profile: { followers: num(profile.followers_count) ?? num(profile.fan_count), following: null, posts: null },
    totals: {
      views: daily.length ? sum(daily.map((d) => d.views)) : sum(inPeriod.map((p) => p.views)),
      reach: null,
      likes: sum(inPeriod.map((p) => p.likes)),
      comments: sum(inPeriod.map((p) => p.comments)),
      shares: sum(inPeriod.map((p) => p.shares)),
      saves: null,
      replies: null,
    },
    daily,
    posts,
  };
}

// ---------------------------------------------------------------- Threads

async function threads(intg, { since, now }) {
  const id = intg.internalId;
  const url = (path, params = {}) =>
    `https://graph.threads.net/v1.0/${path}?${new URLSearchParams({ ...params, access_token: intg.token })}`;
  const range = { since: String(unix(since)), until: String(unix(now)) };

  let followers = null;
  try {
    followers = byName((await getJson(url(`${id}/threads_insights`, { metric: 'followers_count' }))).data).followers_count ?? null;
  } catch (err) {
    if (err.tokenProblem) throw err;
  }

  let daily = [];
  try {
    const res = await getJson(url(`${id}/threads_insights`, { metric: 'views', ...range }));
    const values = (res.data ?? []).find((d) => d.name === 'views')?.values ?? [];
    daily = values.map((v) => ({ day: metaDay(v.end_time), views: num(v.value) ?? 0 }));
  } catch (err) {
    if (err.tokenProblem) throw err;
  }

  let account = {};
  try {
    account = byName((await getJson(url(`${id}/threads_insights`, { metric: 'likes,replies,reposts,quotes', ...range }))).data);
  } catch (err) {
    if (err.tokenProblem) throw err;
  }

  const list = [];
  let next = url(`${id}/threads`, {
    fields: 'id,text,timestamp,permalink,media_type,media_url,thumbnail_url',
    since: range.since,
    limit: '50',
  });
  while (next && list.length < MAX_POSTS) {
    const page = await getJson(next);
    list.push(...(page.data ?? []).filter((t) => t.media_type !== 'REPOST_FACADE'));
    next = page.paging?.next ?? null;
  }
  const posts = await pool4(list.slice(0, MAX_POSTS), async (t) => {
    const posted = Date.parse(t.timestamp);
    const numbers = await cachedPost(`th:${t.id}`, posted, now, async () => {
      for (const metrics of ['views,likes,replies,reposts,quotes,shares', 'views,likes,replies,reposts,quotes']) {
        try {
          return byName((await getJson(url(`${t.id}/insights`, { metric: metrics }))).data);
        } catch (err) {
          if (err.tokenProblem) throw err;
        }
      }
      return {};
    });
    const kind = t.media_type === 'VIDEO' ? 'video' : t.media_type === 'CAROUSEL_ALBUM' ? 'carousel' : t.media_type === 'IMAGE' ? 'image' : 'text';
    return {
      id: t.id,
      url: t.permalink ?? null,
      caption: t.text ?? '',
      thumbnail: t.thumbnail_url ?? (t.media_type === 'IMAGE' ? t.media_url : null) ?? null,
      kind,
      postedAt: new Date(posted).toISOString(),
      views: numbers.views ?? null,
      reach: null,
      likes: numbers.likes ?? null,
      comments: numbers.replies ?? null,
      shares: sum([numbers.reposts ?? null, numbers.quotes ?? null, numbers.shares ?? null]),
      saves: null,
    };
  });

  return {
    profile: { followers, following: null, posts: null },
    totals: {
      views: daily.length ? sum(daily.map((d) => d.views)) : sum(posts.map((p) => p.views)),
      reach: null,
      likes: account.likes ?? null,
      comments: account.replies ?? null,
      shares: sum([account.reposts ?? null, account.quotes ?? null]),
      saves: null,
      replies: account.replies ?? null,
    },
    daily,
    posts,
  };
}

// ---------------------------------------------------------------- TikTok

async function tiktok(intg, { since }) {
  const auth = { Authorization: `Bearer ${intg.token}` };
  let user = {};
  try {
    const info = await getJson(
      'https://open.tiktokapis.com/v2/user/info/?fields=follower_count,following_count,likes_count,video_count',
      { headers: auth }
    );
    user = info.data?.user ?? {};
  } catch (err) {
    if (err.tokenProblem) throw err;
    console.warn(`[live] tiktok ${intg.id} user info: ${err.message}`);
  }

  const videos = [];
  let cursor;
  for (let page = 0; page < 6 && videos.length < MAX_POSTS; page++) {
    const res = await getJson(
      'https://open.tiktokapis.com/v2/video/list/?fields=id,title,video_description,create_time,cover_image_url,share_url,view_count,like_count,comment_count,share_count',
      {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/json' },
        body: JSON.stringify(cursor ? { max_count: 20, cursor } : { max_count: 20 }),
      }
    );
    let older = false;
    for (const v of res.data?.videos ?? []) {
      if (v.create_time * 1000 < since) {
        older = true;
        break;
      }
      videos.push(v);
    }
    if (older || !res.data?.has_more) break;
    cursor = res.data.cursor;
  }
  const posts = videos.slice(0, MAX_POSTS).map((v) => ({
    id: String(v.id),
    url: v.share_url ?? null,
    caption: v.video_description || v.title || '',
    thumbnail: v.cover_image_url ?? null,
    kind: 'video',
    postedAt: new Date(v.create_time * 1000).toISOString(),
    views: num(v.view_count),
    reach: null,
    likes: num(v.like_count),
    comments: num(v.comment_count),
    shares: num(v.share_count),
    saves: null,
  }));
  return {
    profile: { followers: num(user.follower_count), following: num(user.following_count), posts: num(user.video_count) },
    totals: {
      views: sum(posts.map((p) => p.views)),
      reach: null,
      likes: sum(posts.map((p) => p.likes)),
      comments: sum(posts.map((p) => p.comments)),
      shares: sum(posts.map((p) => p.shares)),
      saves: null,
      replies: null,
    },
    // TikTok has no views per day for an account; the app builds them from its snapshots.
    daily: [],
    posts,
    perPost: true,
  };
}

const NETWORK_NAMES = {
  'instagram-standalone': 'Instagram',
  instagram: 'Instagram',
  facebook: 'Facebook',
  threads: 'Threads',
  tiktok: 'TikTok',
};

const ADAPTERS = {
  'instagram-standalone': instagram,
  instagram,
  facebook,
  threads,
  tiktok,
};

// ---------------------------------------------------------------- the question

const results = new Map();
const running = new Map();

// Asking Postiz for the account's numbers makes it renew an expired login first.
async function renewLogin(org, intg) {
  try {
    await http(`${POSTIZ_INTERNAL_URL}/api/public/v1/analytics/${encodeURIComponent(intg.id)}?date=1`, {
      headers: { Authorization: org.apiKey },
      signal: AbortSignal.timeout(45_000),
    });
  } catch {
    // the next question will say what's wrong
  }
}

async function compute(org, integrationId, days, now) {
  let intg = await store.integration(org.id, integrationId);
  if (!intg || intg.deletedAt) throw new LiveError('That account is not in the posting engine.', 404);
  const network = intg.providerIdentifier;
  if (!ADAPTERS[network]) throw new LiveError(`${network} doesn't share numbers with apps.`, 422);
  if (intg.disabled || intg.refreshNeeded || intg.inBetweenSteps) {
    throw new LiveError('This account needs to be connected again in Fifofarm.', 409);
  }
  const since = now - days * DAY;
  const expires = intg.tokenExpiration ? Date.parse(intg.tokenExpiration) : null;
  if (expires && expires < now + 60_000) {
    await renewLogin(org, intg);
    intg = (await store.integration(org.id, integrationId)) ?? intg;
  }
  let data;
  try {
    data = await ADAPTERS[network](intg, { since, now });
  } catch (err) {
    if (!(err instanceof LiveError) || !err.tokenProblem) throw err;
    await renewLogin(org, intg);
    const fresh = await store.integration(org.id, integrationId);
    if (!fresh || fresh.token === intg.token) {
      console.warn(`[live] ${network} ${integrationId}: ${err.message}`);
      throw new LiveError(`${NETWORK_NAMES[network]} said: “${err.message}” Connect it again in Fifofarm if this stays.`, 409);
    }
    data = await ADAPTERS[network](fresh, { since, now });
  }
  return {
    network,
    days,
    since: new Date(since).toISOString(),
    fetchedAt: new Date(now).toISOString(),
    profile: data.profile,
    totals: data.totals,
    daily: data.daily,
    dailyFromPosts: !!data.perPost,
    posts: data.posts.sort((a, b) => Date.parse(b.postedAt) - Date.parse(a.postedAt)),
  };
}

export async function orgForKey(key) {
  const clean = String(key || '').replace(/^Bearer\s+/i, '').trim();
  if (!clean || clean.length > 200) return null;
  return store.orgForKey(clean);
}

export async function liveNumbers(org, integrationId, { days = 30, force = false, now = Date.now() } = {}) {
  const span = Math.min(90, Math.max(1, Math.round(Number(days) || 30)));
  const key = `${org.id}:${integrationId}:${span}`;
  const hit = results.get(key);
  if (hit && now - hit.at < (force ? FORCE_MIN_AGE : RESULT_TTL)) return hit.value;
  if (running.has(key)) return running.get(key);
  const job = compute(org, integrationId, span, now)
    .then((value) => {
      results.set(key, { at: now, value });
      return value;
    })
    .finally(() => running.delete(key));
  running.set(key, job);
  return job;
}
