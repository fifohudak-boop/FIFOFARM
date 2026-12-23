// Live numbers: each network is asked directly (here: a fake internet) with the login Postiz saved.
import './helpers/tempdata.js';
import { FAKE_POSTIZ_PORT } from './helpers/fake-postiz-env.js';
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { clearCaches, facebookViewNotes, liveNumbers, orgForKey, useFakes } from '../server/live.js';

const DAY = 864e5;
const NOW = Date.parse('2026-12-22T13:00:00Z');
const ORG = { id: 'org1', apiKey: 'KEY123' };

let integrations;
let calls;
let routes;

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const fakeFetch = async (url, init = {}) => {
  const u = new URL(url);
  calls.push({ url: u, init });
  for (const [match, answer] of routes) {
    if (match(u, init)) return answer(u, init);
  }
  return json({ error: { message: `no fake for ${u.pathname}`, code: 100 } }, 400);
};

beforeEach(() => {
  calls = [];
  routes = [];
  integrations = {
    ig: { id: 'ig', internalId: '1784', providerIdentifier: 'instagram-standalone', token: 'IGTOKEN', tokenExpiration: new Date(NOW + 30 * DAY), disabled: false, refreshNeeded: false, inBetweenSteps: false, deletedAt: null },
    tt: { id: 'tt', internalId: 'open1', providerIdentifier: 'tiktok', token: 'TTTOKEN', tokenExpiration: new Date(NOW + DAY), disabled: false, refreshNeeded: false, inBetweenSteps: false, deletedAt: null },
    fb: { id: 'fb', internalId: 'page1', providerIdentifier: 'facebook', token: 'PAGETOKEN', tokenExpiration: null, disabled: false, refreshNeeded: false, inBetweenSteps: false, deletedAt: null },
    th: { id: 'th', internalId: 'th1', providerIdentifier: 'threads', token: 'THTOKEN', tokenExpiration: new Date(NOW + 30 * DAY), disabled: false, refreshNeeded: false, inBetweenSteps: false, deletedAt: null },
    x: { id: 'x', internalId: 'x1', providerIdentifier: 'x', token: 'X', disabled: false, deletedAt: null },
  };
  useFakes({
    store: {
      orgForKey: async (key) => (key === ORG.apiKey ? ORG : null),
      integration: async (orgId, id) => (orgId === ORG.id && integrations[id] ? { ...integrations[id] } : null),
    },
    fetch: fakeFetch,
  });
  clearCaches();
});

const igRoutes = ({ viewsMetricBroken = false, facebookVia = 'facebook_views' } = {}) => [
  [(u) => u.pathname === '/v25.0/1784' , () => json({ followers_count: 5120, follows_count: 80, media_count: 41 })],
  [
    (u) => u.pathname === '/v25.0/1784/insights' && u.searchParams.get('metric').includes('likes'),
    (u) => {
      const span = Number(u.searchParams.get('until')) - Number(u.searchParams.get('since'));
      assert.ok(span <= 30 * 86400, 'Instagram answers up to 30 days at a time');
      return json({
        data: ['views', 'likes', 'comments', 'shares', 'saves', 'replies', 'reach']
          .filter((m) => u.searchParams.get('metric').split(',').includes(m))
          .map((name) => ({ name, total_value: { value: name === 'views' ? 250000 : name === 'reach' ? 90000 : 100 } })),
      });
    },
  ],
  [
    (u) => u.pathname === '/v25.0/1784/insights' && u.searchParams.get('metric') === 'views',
    (u) => json({ data: [{ name: 'views', total_value: { value: Number(u.searchParams.get('since')) % 7 } }] }),
  ],
  [
    (u) => u.pathname === '/v25.0/1784/media' && !u.searchParams.get('after'),
    (u) =>
      json({
        data: [
          { id: 'm1', caption: 'phone reel', media_type: 'VIDEO', media_product_type: 'REELS', permalink: 'https://www.instagram.com/reel/AAA/', thumbnail_url: 'https://cdn/m1.jpg', timestamp: new Date(NOW - 3600e3).toISOString(), like_count: 900, comments_count: 40 },
          { id: 'm2', caption: 'photo', media_type: 'IMAGE', media_product_type: 'FEED', permalink: 'https://www.instagram.com/p/BBB/', media_url: 'https://cdn/m2.jpg', timestamp: new Date(NOW - 3 * DAY).toISOString(), like_count: 50, comments_count: 2 },
        ],
        paging: { next: `https://graph.instagram.com/v25.0/1784/media?after=CUR&access_token=${u.searchParams.get('access_token')}` },
      }),
  ],
  [
    (u) => u.pathname === '/v25.0/1784/media' && u.searchParams.get('after') === 'CUR',
    () =>
      json({
        data: [
          { id: 'm3', caption: 'old', media_type: 'IMAGE', permalink: 'https://www.instagram.com/p/CCC/', timestamp: new Date(NOW - 40 * DAY).toISOString() },
        ],
        paging: {},
      }),
  ],
  [
    (u) => /^\/v25\.0\/m\d\/insights$/.test(u.pathname),
    (u) => {
      const metrics = u.searchParams.get('metric').split(',');
      const asked = metrics.join();
      if (['facebook_views', 'crossposted_views', 'total_views'].includes(asked)) {
        if (!u.pathname.includes('m1') || asked !== facebookVia) {
          return json({ error: { message: 'Media is not shared to Facebook', code: 100, error_subcode: 2207086 } }, 400);
        }
        // Facebook views alone, or Instagram + Facebook together.
        const value = asked === 'facebook_views' ? 4200 : 184200;
        return json({ data: [{ name: asked, values: [{ value }] }] });
      }
      if (viewsMetricBroken && u.pathname.includes('m2') && metrics.includes('views')) {
        return json({ error: { message: 'The Media Insights API does not support the views metric for this media', code: 100 } }, 400);
      }
      return json({ data: metrics.map((name) => ({ name, values: [{ value: name === 'views' ? 180000 : 7 }] })) });
    },
  ],
];

test('Instagram: every post of the period, today included, straight from Instagram', async () => {
  routes = igRoutes({ viewsMetricBroken: true });
  const live = await liveNumbers(ORG, 'ig', { days: 30, now: NOW });
  assert.equal(live.network, 'instagram-standalone');
  assert.deepEqual(live.profile, { followers: 5120, following: 80, posts: 41 });
  // Instagram's own views, plus the Facebook views of reels shared there.
  assert.equal(live.totals.views, 254200);
  assert.equal(live.totals.reach, 90000);
  // Posts older than the period are left out; paging stops there.
  assert.deepEqual(live.posts.map((p) => p.id), ['m1', 'm2']);
  assert.equal(calls.filter((c) => c.url.searchParams.get('after') === 'CUR').length, 1);
  const reel = live.posts[0];
  assert.equal(reel.kind, 'video');
  assert.equal(reel.views, 184200, 'views on Instagram and on Facebook, like Instagram\'s own grid');
  assert.equal(reel.url, 'https://www.instagram.com/reel/AAA/');
  assert.equal(reel.thumbnail, 'https://cdn/m1.jpg');
  // Views it got on Facebook (shared from Instagram); a post that wasn't shared has none.
  assert.equal(reel.facebookViews, 4200);
  assert.equal(live.posts[1].facebookViews, null);
  assert.equal(live.totals.facebookViews, 4200);
  // A post whose views can't be asked still has the rest.
  assert.equal(live.posts[1].views, null);
  assert.equal(live.posts[1].reach, 7);
  // One day per day of the period, today included; the last ask ends now.
  assert.equal(live.daily.length, 31);
  assert.equal(live.daily.at(-1).day, '2026-12-22');
  const today = calls.find((c) => c.url.searchParams.get('metric') === 'views' && Number(c.url.searchParams.get('since')) === Date.parse('2026-12-22T00:00:00Z') / 1000);
  assert.equal(Number(today.url.searchParams.get('until')), NOW / 1000);
  // The token goes to Instagram, not anywhere else.
  assert.ok(calls.every((c) => c.url.hostname === 'graph.instagram.com'));
});

test('Instagram: Facebook views from the Instagram + Facebook total when facebook_views is refused', async () => {
  routes = igRoutes({ facebookVia: 'crossposted_views' });
  const live = await liveNumbers(ORG, 'ig', { days: 30, now: NOW });
  assert.equal(live.posts[0].facebookViews, 4200);
  assert.equal(live.posts[0].views, 184200);
  assert.equal(live.posts[1].facebookViews, null);
  // What Instagram said is kept for the owner to check, without any token.
  const notes = facebookViewNotes().ig;
  const m1 = notes.find((n) => n.mediaId === 'm1');
  assert.match(m1.tried.facebook_views, /^refused: Media is not shared to Facebook/);
  assert.equal(m1.tried.crossposted_views, 184200);
  assert.equal(m1.tried.total_views, undefined, 'stops once a number came');
  assert.ok(!JSON.stringify(notes).includes('IGTOKEN'));
});

test('Instagram: 90 days are asked 30 at a time; settled days are remembered', async () => {
  routes = igRoutes();
  const first = await liveNumbers(ORG, 'ig', { days: 90, now: NOW });
  assert.equal(first.totals.views, 754200);
  assert.equal(first.totals.reach, null, 'reach of separate months does not add up');
  const dayAsks = () => calls.filter((c) => c.url.searchParams.get('metric') === 'views').length;
  assert.equal(dayAsks(), 91);
  calls = [];
  // A minute later it's the same answer, without asking Instagram again.
  await liveNumbers(ORG, 'ig', { days: 90, now: NOW + 60_000 });
  assert.equal(calls.length, 0);
  // Asking again within seconds of an answer doesn't ask Instagram either, even forced.
  await liveNumbers(ORG, 'ig', { days: 90, now: NOW + 5_000, force: true });
  assert.equal(calls.length, 0);
});

test('Instagram: forced refresh asks again, but only the last days', async () => {
  routes = igRoutes();
  await liveNumbers(ORG, 'ig', { days: 30, now: NOW });
  calls = [];
  await liveNumbers(ORG, 'ig', { days: 30, now: NOW + 30_000, force: true });
  const dayAsks = calls.filter((c) => c.url.searchParams.get('metric') === 'views');
  assert.ok(dayAsks.length > 0 && dayAsks.length <= 3, `asked ${dayAsks.length} days again`);
});

test('an expired login is renewed through the posting engine first', async () => {
  integrations.ig.tokenExpiration = new Date(NOW - 1000);
  let renewed = false;
  routes = [
    [
      (u) => u.port === String(FAKE_POSTIZ_PORT) && u.pathname === '/api/public/v1/analytics/ig',
      (_u, init) => {
        assert.equal(init.headers.Authorization, 'KEY123');
        renewed = true;
        integrations.ig.token = 'NEWTOKEN';
        integrations.ig.tokenExpiration = new Date(NOW + 60 * DAY);
        return json([]);
      },
    ],
    ...igRoutes(),
  ];
  await liveNumbers(ORG, 'ig', { days: 7, now: NOW });
  assert.ok(renewed);
  const asked = calls.filter((c) => c.url.hostname === 'graph.instagram.com');
  assert.ok(asked.length && asked.every((c) => c.url.searchParams.get('access_token') === 'NEWTOKEN'));
});

test('a revoked login says to connect again', async () => {
  routes = [
    [(u) => u.hostname === 'graph.instagram.com', () => json({ error: { message: 'Error validating access token', code: 190, type: 'OAuthException' } }, 400)],
    [(u) => u.port === String(FAKE_POSTIZ_PORT), () => json([])],
  ];
  await assert.rejects(liveNumbers(ORG, 'ig', { days: 7, now: NOW }), (err) => err.status === 409 && /connect it again/i.test(err.message));
});

test('TikTok: video list until the period starts; totals from those videos', async () => {
  routes = [
    [
      (u) => u.pathname === '/v2/user/info/',
      (_u, init) => {
        assert.equal(init.headers.Authorization, 'Bearer TTTOKEN');
        return json({ data: { user: { follower_count: 300, following_count: 3, likes_count: 9000, video_count: 12 } }, error: { code: 'ok' } });
      },
    ],
    [
      (u) => u.pathname === '/v2/video/list/',
      (_u, init) => {
        const body = JSON.parse(init.body);
        if (!body.cursor) {
          return json({
            data: {
              videos: [
                { id: 'v1', video_description: 'new', create_time: (NOW - 3600e3) / 1000, share_url: 'https://tiktok.com/@m/video/v1', cover_image_url: 'https://c/v1', view_count: 12000, like_count: 800, comment_count: 20, share_count: 5 },
                { id: 'v2', title: 'older', create_time: (NOW - 5 * DAY) / 1000, view_count: 3000, like_count: 100, comment_count: 1, share_count: 0 },
              ],
              cursor: 99,
              has_more: true,
            },
            error: { code: 'ok' },
          });
        }
        assert.equal(body.cursor, 99);
        return json({ data: { videos: [{ id: 'v3', create_time: (NOW - 60 * DAY) / 1000, view_count: 1 }], has_more: true, cursor: 100 }, error: { code: 'ok' } });
      },
    ],
  ];
  const live = await liveNumbers(ORG, 'tt', { days: 30, now: NOW });
  assert.deepEqual(live.posts.map((p) => p.id), ['v1', 'v2']);
  assert.equal(live.totals.views, 15000);
  assert.equal(live.profile.followers, 300);
  assert.equal(live.dailyFromPosts, true);
  assert.equal(calls.filter((c) => c.url.pathname === '/v2/video/list/').length, 2);
});

test('Facebook Page: views per day and every post with its numbers', async () => {
  routes = [
    [(u) => u.pathname === '/v25.0/page1', () => json({ followers_count: 40, fan_count: 38 })],
    [
      (u) => u.pathname === '/v25.0/page1/insights',
      () =>
        json({
          data: [
            {
              name: 'page_media_view',
              values: [
                { value: 10, end_time: '2026-12-21T08:00:00+0000' },
                { value: 25, end_time: '2026-12-22T08:00:00+0000' },
              ],
            },
          ],
        }),
    ],
    [
      (u) => u.pathname === '/v25.0/page1/published_posts',
      () =>
        json({
          data: [
            { id: 'page1_p1', message: 'hello', created_time: new Date(NOW - DAY).toISOString(), permalink_url: 'https://facebook.com/p1', full_picture: 'https://f/p1.jpg', reactions: { summary: { total_count: 4 } }, comments: { summary: { total_count: 1 } }, shares: { count: 2 } },
          ],
        }),
    ],
    [(u) => u.pathname === '/v25.0/page1_p1/insights', () => json({ data: [{ name: 'post_media_view', values: [{ value: 30 }] }, { name: 'post_total_media_view_unique', values: [{ value: 20 }] }] })],
  ];
  const live = await liveNumbers(ORG, 'fb', { days: 7, now: NOW });
  assert.deepEqual(live.daily, [
    { day: '2026-12-20', views: 10 },
    { day: '2026-12-21', views: 25 },
  ]);
  assert.equal(live.totals.views, 35);
  assert.deepEqual(
    { views: live.posts[0].views, reach: live.posts[0].reach, likes: live.posts[0].likes, shares: live.posts[0].shares },
    { views: 30, reach: 20, likes: 4, shares: 2 }
  );
  assert.equal(live.profile.followers, 40);
});

test('Threads: followers, views per day and each thread', async () => {
  routes = [
    [
      (u) => u.pathname === '/v1.0/th1/threads_insights' && u.searchParams.get('metric') === 'followers_count',
      () => json({ data: [{ name: 'followers_count', total_value: { value: 77 } }] }),
    ],
    [
      (u) => u.pathname === '/v1.0/th1/threads_insights' && u.searchParams.get('metric') === 'views',
      () => json({ data: [{ name: 'views', values: [{ value: 5, end_time: '2026-12-22T08:00:00+0000' }] }] }),
    ],
    [
      (u) => u.pathname === '/v1.0/th1/threads_insights',
      () => json({ data: ['likes', 'replies', 'reposts', 'quotes'].map((name) => ({ name, total_value: { value: 2 } })) }),
    ],
    [
      (u) => u.pathname === '/v1.0/th1/threads',
      () => json({ data: [{ id: 't1', text: 'hi', timestamp: new Date(NOW - 3600e3).toISOString(), permalink: 'https://threads.net/t1', media_type: 'TEXT_POST' }, { id: 'r', media_type: 'REPOST_FACADE', timestamp: new Date(NOW).toISOString() }] }),
    ],
    [(u) => u.pathname === '/v1.0/t1/insights', (u) => json({ data: u.searchParams.get('metric').split(',').map((name) => ({ name, values: [{ value: 3 }] })) })],
  ];
  const live = await liveNumbers(ORG, 'th', { days: 7, now: NOW });
  assert.equal(live.profile.followers, 77);
  assert.equal(live.totals.views, 5);
  assert.equal(live.totals.likes, 2);
  assert.deepEqual(live.posts.map((p) => [p.id, p.views, p.comments, p.shares]), [['t1', 3, 3, 9]]);
});

test('networks without numbers, unknown accounts and API keys', async () => {
  await assert.rejects(liveNumbers(ORG, 'x', { now: NOW }), (err) => err.status === 422);
  await assert.rejects(liveNumbers(ORG, 'nope', { now: NOW }), (err) => err.status === 404);
  integrations.ig.refreshNeeded = true;
  await assert.rejects(liveNumbers(ORG, 'ig', { now: NOW }), (err) => err.status === 409);
  assert.equal(await orgForKey(''), null);
  assert.equal(await orgForKey('wrong'), null);
  assert.deepEqual(await orgForKey('Bearer KEY123'), ORG);
});

test('TikTok: a missing permission is shown as TikTok said it, not as a dead login', async () => {
  routes = [
    [
      (u) => u.pathname === '/v2/user/info/',
      () => json({ data: {}, error: { code: 'scope_not_authorized', message: 'The user did not authorize the scope required for completing this request.' } }, 401),
    ],
    [
      (u) => u.pathname === '/v2/video/list/',
      () => json({ data: {}, error: { code: 'scope_not_authorized', message: 'The user did not authorize the scope required for completing this request.' } }, 401),
    ],
  ];
  await assert.rejects(liveNumbers(ORG, 'tt', { days: 7, now: NOW }), (err) => err.status === 502 && /did not authorize the scope/.test(err.message));
  assert.equal(calls.filter((c) => c.url.port === String(FAKE_POSTIZ_PORT)).length, 0, 'no login renewal for a permission problem');
});

test('a login the network keeps refusing says what the network said', async () => {
  routes = [
    [(u) => u.hostname === 'open.tiktokapis.com', () => json({ data: {}, error: { code: 'access_token_invalid', message: 'The access token is invalid or not found in the request.' } }, 401)],
    [(u) => u.port === String(FAKE_POSTIZ_PORT), () => json([])],
  ];
  await assert.rejects(
    liveNumbers(ORG, 'tt', { days: 7, now: NOW }),
    (err) => err.status === 409 && /TikTok said: “The access token is invalid/.test(err.message)
  );
});
