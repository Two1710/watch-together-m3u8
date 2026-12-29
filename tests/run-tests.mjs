import assert from 'node:assert/strict';
import WebSocket from 'ws';
import {
  computeTargetTime,
  evaluateDriftCorrection,
  sanitizeMediaTime,
  sanitizePlaybackRate,
} from '../src/syncMath.js';
import {
  isBlockedIP,
  looksLikeM3u8Content,
  rewriteM3u8Playlist,
  validatePublicHttpUrl,
} from '../src/hlsProxy.js';
import { RoomManager, unwrapStreamUrl } from '../src/roomManager.js';
import {
  normalizeImageUrl,
  normalizeMovieDetailPayload,
  normalizeMovieListPayload,
} from '../src/movieApi.js';
import { buildAntiSleepPingUrl, createAntiSleepController } from '../src/antiSleep.js';
import { createAppServer } from '../src/server.js';
import { convertSrtToVtt, unwrapStreamUrl as unwrapClientStreamUrl } from '../public/js/player.js';

async function run() {
  let passed = 0;
  async function test(name, fn) {
    await fn();
    passed += 1;
    console.log(`PASS: ${name}`);
  }

  // 1. syncMath pure logic
  await test('syncMath: computeTargetTime advancing and paused', () => {
    const playing = {
      isPlaying: true,
      anchorTime: 100,
      anchorServerMs: 10_000,
      playbackRate: 1.5,
    };
    assert.equal(computeTargetTime(playing, 12_000), 103);

    const paused = { ...playing, isPlaying: false };
    assert.equal(computeTargetTime(paused, 25_000), 100);

    assert.equal(sanitizeMediaTime(-5), 0);
    assert.equal(sanitizeMediaTime(Number.NaN), 0);
    assert.equal(sanitizePlaybackRate(99), 4);
    assert.equal(sanitizePlaybackRate(0.01), 0.25);
  });

  await test('syncMath: drift correction tiers (none / rate / seek)', () => {
    const none = evaluateDriftCorrection({
      localTime: 50.0,
      targetTime: 50.45,
      baseRate: 1,
      isPlaying: true,
    });
    assert.equal(none.action, 'none');

    const softGentle = evaluateDriftCorrection({
      localTime: 50.0,
      targetTime: 51.0,
      baseRate: 1,
      isPlaying: true,
    });
    assert.equal(softGentle.action, 'rate');
    assert.equal(softGentle.adjustedRate, 1.04);

    const softMedium = evaluateDriftCorrection({
      localTime: 50.0,
      targetTime: 52.0,
      baseRate: 1,
      isPlaying: true,
    });
    assert.equal(softMedium.action, 'rate');
    assert.equal(softMedium.adjustedRate, 1.07);

    const hardJump = evaluateDriftCorrection({
      localTime: 50.0,
      targetTime: 53.5,
      baseRate: 1,
      isPlaying: true,
    });
    assert.equal(hardJump.action, 'seek');
    assert.equal(hardJump.targetTime, 53.5);
  });

  // 2. HLS proxy SSRF protection & playlist rewriter
  await test('hlsProxy: blocks private, loopback, link-local, metadata, and IPv6-mapped IPs', async () => {
    for (const badIp of [
      '127.0.0.1',
      '10.0.0.5',
      '172.16.0.1',
      '192.168.1.10',
      '169.254.169.254',
      '100.64.0.1',
      '0.0.0.0',
      '::1',
      'fe80::1',
      'fc00::1',
      '::ffff:169.254.169.254',
      '::ffff:127.0.0.1',
    ]) {
      assert.equal(isBlockedIP(badIp), true, `Expected ${badIp} to be blocked`);
    }
    assert.equal(isBlockedIP('93.184.216.34'), false);
    assert.equal(isBlockedIP('1.1.1.1'), false);

    await assert.rejects(() => validatePublicHttpUrl('http://169.254.169.254/latest/meta-data/'));
    await assert.rejects(() => validatePublicHttpUrl('http://localhost:8080/api/health'));
    await assert.rejects(() => validatePublicHttpUrl('file:///etc/passwd'));

    const okUrl = await validatePublicHttpUrl('https://cdn.example.com/live/index.m3u8', async () => [
      { address: '93.184.216.34', family: 4 },
    ]);
    assert.equal(okUrl.hostname, 'cdn.example.com');
  });

  await test('hlsProxy: rewrites relative/absolute segment and tag URIs in m3u8', () => {
    const sample = [
      '#EXTM3U',
      '#EXT-X-VERSION:3',
      '#EXT-X-KEY:METHOD=AES-128,URI="keys/enc.key"',
      '#EXT-X-MAP:URI="/init/seg0.mp4"',
      '#EXTINF:6.0,',
      'seg-001.ts',
      '#EXTINF:6.0,',
      'https://other.cdn.example/seg-002.ts',
    ].join('\n');

    const rewritten = rewriteM3u8Playlist(sample, 'https://stream.example.com/movie/master.m3u8');
    assert.ok(
      rewritten.includes(
        'URI="/api/hls-proxy?url=https%3A%2F%2Fstream.example.com%2Fmovie%2Fkeys%2Fenc.key"'
      )
    );
    assert.ok(
      rewritten.includes(
        'URI="/api/hls-proxy?url=https%3A%2F%2Fstream.example.com%2Finit%2Fseg0.mp4"'
      )
    );
    assert.ok(
      rewritten.includes(
        '/api/hls-proxy?url=https%3A%2F%2Fstream.example.com%2Fmovie%2Fseg-001.ts'
      )
    );
    assert.ok(
      rewritten.includes(
        '/api/hls-proxy?url=https%3A%2F%2Fother.cdn.example%2Fseg-002.ts'
      )
    );
  });

  // 3. SRT -> VTT converter & embed player URL unwrapper
  await test('player: converts SRT timestamps to WebVTT and unwraps embed player URLs', () => {
    const srt = '1\r\n00:00:01,250 --> 00:00:04,500\r\nXin chào rạp phim!\r\n';
    const vtt = convertSrtToVtt(srt);
    assert.ok(vtt.startsWith('WEBVTT\n\n'));
    assert.ok(vtt.includes('00:00:01.250 --> 00:00:04.500'));

    const phimapiEmbed =
      'https://player.phimapi.com/player/?url=https://a.kvp1226.com/20261023/1yQicUf8/index.m3u8';
    const expectedDirect = 'https://a.kvp1226.com/20261023/1yQicUf8/index.m3u8';
    assert.equal(unwrapStreamUrl(phimapiEmbed), expectedDirect);
    assert.equal(unwrapClientStreamUrl(phimapiEmbed), expectedDirect);

    const encodedEmbed =
      'https://player.example.com/?url=' + encodeURIComponent(expectedDirect);
    assert.equal(unwrapStreamUrl(encodedEmbed), expectedDirect);
    assert.equal(unwrapClientStreamUrl(encodedEmbed), expectedDirect);

    const unencodedWithQuery =
      'https://player.example.com/?url=https://cdn.example.com/v/index.m3u8?token=abc&exp=999';
    assert.equal(
      unwrapStreamUrl(unencodedWithQuery),
      'https://cdn.example.com/v/index.m3u8?token=abc&exp=999'
    );

    assert.equal(looksLikeM3u8Content('#EXTM3U\n#EXT-X-VERSION:3'), true);
    assert.equal(looksLikeM3u8Content('<!DOCTYPE html><html></html>'), false);
  });

  // 4. RoomManager logic
  await test('roomManager: passcode, host-only permissions, and host transfer', () => {
    const rm = new RoomManager();
    const room = rm.createRoom({
      name: 'Phòng Test',
      passcode: '1234',
      hostControlOnly: true,
    });

    assert.throws(() => rm.joinRoom(room.code, { memberId: 'u1', displayName: 'A', passcode: 'wrong' }));

    rm.joinRoom(room.code, { memberId: 'u1', displayName: 'HostA', passcode: '1234' });
    rm.joinRoom(room.code, { memberId: 'u2', displayName: 'GuestB', passcode: '1234' });
    assert.equal(room.hostId, 'u1');

    assert.throws(() => rm.updatePlayback(room, 'u2', { isPlaying: true }));
    rm.updatePlayback(room, 'u1', {
      streamUrl: 'https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8',
      isPlaying: true,
      anchorTime: 42,
    });
    assert.equal(room.playback.isPlaying, true);
    assert.equal(room.playback.anchorTime, 42);

    const leaveResult = rm.leaveRoom(room.code, 'u1');
    assert.equal(leaveResult.newHost.id, 'u2');
    assert.equal(room.hostId, 'u2');

    // Empty room auto-pauses
    rm.leaveRoom(room.code, 'u2');
    assert.equal(room.playback.isPlaying, false);
  });

  // 5. End-to-end live HTTP + WebSocket sync test
  await test('server e2e: REST endpoints, SSRF block, and 2-client WebSocket sync', async () => {
    const { server } = createAppServer({ enableProxy: true });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const healthRes = await fetch(`${baseUrl}/api/health`);
      assert.equal(healthRes.status, 200);
      const health = await healthRes.json();
      assert.equal(health.status, 'ok');

      const faviconRes = await fetch(`${baseUrl}/favicon.ico`);
      assert.equal(faviconRes.status, 204);

      const hlsBundleRes = await fetch(`${baseUrl}/vendor/hls.min.js`);
      assert.equal(hlsBundleRes.status, 200);
      const hlsText = await hlsBundleRes.text();
      assert.ok(hlsText.length > 50_000, 'Expected full hls.min.js bundle');

      const mathRes = await fetch(`${baseUrl}/js/syncMath.js`);
      assert.equal(mathRes.status, 200);

      const ssrfRes = await fetch(
        `${baseUrl}/api/hls-proxy?url=${encodeURIComponent('http://169.254.169.254/latest/meta-data/')}`
      );
      assert.equal(ssrfRes.status, 400);

      const createRes = await fetch(`${baseUrl}/api/rooms`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Đêm Phim',
          streamUrl: 'https://player.phimapi.com/player/?url=https://a.kvp1226.com/20261023/1yQicUf8/index.m3u8',
          streamTitle: 'PhimAPI Embed Test',
        }),
      });
      assert.equal(createRes.status, 201);
      const created = await createRes.json();
      assert.equal(created.code.length, 6);

      // Connect two WebSocket clients
      const connectClient = () =>
        new Promise((resolve, reject) => {
          const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
          const inbox = [];
          const waiters = [];
          ws.on('message', (data) => {
            const parsed = JSON.parse(data.toString('utf8'));
            const idx = waiters.findIndex((w) => w.predicate(parsed));
            if (idx >= 0) {
              const [waiter] = waiters.splice(idx, 1);
              clearTimeout(waiter.timer);
              waiter.resolve(parsed);
            } else {
              inbox.push(parsed);
            }
          });
          ws.waitFor = (predicate, timeoutMs = 3000) => {
            const existingIdx = inbox.findIndex(predicate);
            if (existingIdx >= 0) {
              return Promise.resolve(inbox.splice(existingIdx, 1)[0]);
            }
            return new Promise((res, rej) => {
              const timer = setTimeout(() => rej(new Error('WS message timeout')), timeoutMs);
              waiters.push({ predicate, resolve: res, timer });
            });
          };
          ws.on('open', () => resolve(ws));
          ws.on('error', reject);
        });

      const hostWs = await connectClient();
      const guestWs = await connectClient();

      try {
        hostWs.send(JSON.stringify({ type: 'join_room', roomCode: created.code, displayName: 'Chủ' }));
        const hostJoined = await hostWs.waitFor((m) => m.type === 'room_state');
        assert.equal(hostJoined.room.members.length, 1);
        assert.equal(
          hostJoined.room.playback.streamUrl,
          'https://a.kvp1226.com/20261023/1yQicUf8/index.m3u8'
        );

        guestWs.send(JSON.stringify({ type: 'join_room', roomCode: created.code, displayName: 'Khách' }));
        const guestJoined = await guestWs.waitFor((m) => m.type === 'room_state');
        assert.equal(guestJoined.room.members.length, 2);

        // Host plays at t=120s
        hostWs.send(JSON.stringify({ type: 'playback_action', action: 'play', anchorTime: 120 }));
        const guestSync = await guestWs.waitFor((m) => m.type === 'playback_update');
        assert.equal(guestSync.playback.isPlaying, true);
        assert.equal(guestSync.playback.anchorTime, 120);

        // Host sends chat
        hostWs.send(JSON.stringify({ type: 'chat_send', text: 'Bắt đầu phim nào!' }));
        const guestChat = await guestWs.waitFor(
          (m) => m.type === 'chat_message' && m.message.type === 'chat'
        );
        assert.equal(guestChat.message.text, 'Bắt đầu phim nào!');
      } finally {
        hostWs.close();
        guestWs.close();
      }
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  // 6. KKPhim / PhimAPI payload normalization & HTTP route integration
  await test('movieApi: normalizes KKPhim search, latest, and episode detail payloads + routes', async () => {
    assert.equal(
      normalizeImageUrl('upload/vod/a.jpg', 'https://phimimg.com'),
      'https://phimimg.com/upload/vod/a.jpg'
    );
    assert.equal(
      normalizeImageUrl('https://phimimg.com/full.webp'),
      'https://phimimg.com/full.webp'
    );

    const list = normalizeMovieListPayload({
      status: true,
      data: {
        APP_DOMAIN_CDN_IMAGE: 'https://phimimg.com',
        items: [
          {
            slug: 'avengers-endgame',
            name: 'Biệt Đội Siêu Anh Hùng',
            origin_name: 'Avengers: Endgame',
            year: 2019,
            quality: 'FHD',
            lang: 'Vietsub',
            episode_current: 'Full',
            poster_url: 'upload/vod/avengers.jpg',
          },
        ],
      },
    });
    assert.equal(list.length, 1);
    assert.equal(list[0].poster, 'https://phimimg.com/upload/vod/avengers.jpg');

    const detail = normalizeMovieDetailPayload({
      status: true,
      movie: {
        slug: 'dao-hai-tac',
        name: 'Đảo Hải Tặc',
        origin_name: 'One Piece',
        year: 1999,
        poster_url: 'https://phimimg.com/op.jpg',
      },
      episodes: [
        {
          server_name: '#Hà Nội (Vietsub)',
          server_data: [
            {
              name: 'Tập 01',
              slug: 'tap-01',
              link_m3u8: 'https://a.kvp1226.com/op/ep1/index.m3u8',
            },
            {
              name: 'Tập 02',
              slug: 'tap-02',
              link_embed: 'https://player.phimapi.com/player/?url=https://a.kvp1226.com/op/ep2/index.m3u8',
            },
          ],
        },
      ],
    });
    assert.equal(detail.servers.length, 1);
    assert.equal(detail.servers[0].episodes.length, 2);
    assert.equal(detail.servers[0].episodes[1].m3u8, 'https://a.kvp1226.com/op/ep2/index.m3u8');

    // Verify /api/movies/* routes with stubbed client
    const stubMovieApi = {
      async getLatestMovies() {
        return list;
      },
      async searchMovies(q) {
        return q === 'avengers' ? list : [];
      },
      async getMovieDetail(slug) {
        if (!/^[a-z0-9-]+$/i.test(slug)) throw new Error('Slug phim không hợp lệ.');
        return detail;
      },
    };
    const { server } = createAppServer({ enableProxy: true, movieApi: stubMovieApi });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    try {
      const searchRes = await fetch(`http://127.0.0.1:${port}/api/movies/search?q=avengers`);
      assert.equal(searchRes.status, 200);
      const searchData = await searchRes.json();
      assert.equal(searchData.items[0].slug, 'avengers-endgame');

      const detailRes = await fetch(`http://127.0.0.1:${port}/api/movies/dao-hai-tac`);
      assert.equal(detailRes.status, 200);
      const detailData = await detailRes.json();
      assert.equal(detailData.servers[0].episodes[0].name, 'Tập 01');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  // 7. Anti-sleep self-ping controller & /api/ping endpoints
  await test('antiSleep: builds ping URL, tracks self-ping status, and serves GET/HEAD /api/ping', async () => {
    assert.equal(
      buildAntiSleepPingUrl('https://watch-together-m3u8-s9rj.onrender.com'),
      'https://watch-together-m3u8-s9rj.onrender.com/api/ping'
    );
    assert.equal(
      buildAntiSleepPingUrl('https://watch-together-m3u8-s9rj.onrender.com/api/health'),
      'https://watch-together-m3u8-s9rj.onrender.com/api/health'
    );
    assert.equal(buildAntiSleepPingUrl('ftp://invalid.local'), '');

    const calls = [];
    const ctrl = createAntiSleepController({
      enabled: true,
      targetBaseUrl: 'https://example.onrender.com',
      intervalMs: 600000,
      fetchImpl: async (url) => {
        calls.push(url);
        return { ok: true, status: 200 };
      },
    });
    assert.equal(ctrl.start(), true);
    assert.equal(ctrl.getStatus().active, true);
    const status = await ctrl.pingOnce();
    assert.equal(status.pingCount, 1);
    assert.equal(status.lastStatus, 200);
    assert.equal(status.lastError, null);
    assert.deepEqual(calls, ['https://example.onrender.com/api/ping']);
    ctrl.stop();
    assert.equal(ctrl.getStatus().active, false);

    const { server } = createAppServer({ enableProxy: true, antiSleep: ctrl });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    try {
      const headRes = await fetch(`http://127.0.0.1:${port}/api/ping`, { method: 'HEAD' });
      assert.equal(headRes.status, 200);

      const getRes = await fetch(`http://127.0.0.1:${port}/api/ping`);
      assert.equal(getRes.status, 200);
      const pingJson = await getRes.json();
      assert.equal(pingJson.ok, true);
      assert.equal(pingJson.antiSleep.pingCount, 1);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  console.log(`\nAll ${passed} tests passed.`);
}

run().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
