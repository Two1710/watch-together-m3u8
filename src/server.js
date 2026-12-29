import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { WebSocketServer } from 'ws';
import { createHlsProxyHandler } from './hlsProxy.js';
import { createMovieApiClient } from './movieApi.js';
import { createAntiSleepController } from './antiSleep.js';
import {
  DEMO_STREAMS,
  RoomManager,
  normalizeRoomCode,
  sanitizeText,
} from './roomManager.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const HLS_DIST_FILE = path.join(ROOT_DIR, 'node_modules', 'hls.js', 'dist', 'hls.min.js');
const SYNC_MATH_FILE = path.join(__dirname, 'syncMath.js');

const ALLOWED_REACTIONS = new Set(['🔥', '😂', '😱', '❤️', '👏', '🍿']);
const HEARTBEAT_INTERVAL_MS = 25000;
const CLEANUP_INTERVAL_MS = 5 * 60 * 1000;

export function createAppServer({
  enableProxy = process.env.ENABLE_HLS_PROXY !== 'false',
  movieApi = createMovieApiClient(),
  antiSleep = createAntiSleepController(),
} = {}) {
  const app = express();
  const roomManager = new RoomManager();

  app.disable('x-powered-by');
  app.use(express.json({ limit: '64kb' }));

  // Serve hls.js locally with long browser cache so returning loads are instant
  app.get('/vendor/hls.min.js', (_req, res) => {
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.sendFile(HLS_DIST_FILE, (err) => {
      if (err && !res.headersSent) {
        res.status(404).send('hls.js bundle not found');
      }
    });
  });

  // Share single-source-of-truth playback sync math with browser client
  app.get('/js/syncMath.js', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.type('application/javascript; charset=utf-8');
    res.sendFile(SYNC_MATH_FILE);
  });

  app.get('/favicon.ico', (_req, res) => {
    res.status(204).end();
  });

  // Lightweight anti-sleep keep-alive endpoints (for self-ping, viewer tabs, or UptimeRobot/Cron-job)
  app.head('/api/ping', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).end();
  });

  app.get('/api/ping', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json({
      ok: true,
      ts: Date.now(),
      rooms: roomManager.rooms.size,
      uptimeSec: Math.round(process.uptime()),
      antiSleep: antiSleep.getStatus(),
    });
  });

  // Health check endpoint for Render
  app.get('/api/health', (_req, res) => {
    res.status(200).json({
      status: 'ok',
      rooms: roomManager.rooms.size,
      proxyEnabled: enableProxy,
      uptimeSec: Math.round(process.uptime()),
      antiSleep: antiSleep.getStatus(),
    });
  });

  // Demo streams & public active rooms
  app.get('/api/bootstrap', (_req, res) => {
    res.json({
      proxyEnabled: enableProxy,
      demoStreams: DEMO_STREAMS,
      publicRooms: roomManager.listPublicRooms(),
    });
  });

  // KKPhim / PhimAPI catalog routes
  app.get('/api/movies/latest', async (req, res) => {
    try {
      const page = Number(req.query.page) || 1;
      const items = await movieApi.getLatestMovies({ page });
      res.setHeader('Cache-Control', 'public, max-age=60');
      res.json({ items });
    } catch (err) {
      res.status(502).json({ error: err?.message || 'Không thể tải danh sách phim mới.' });
    }
  });

  app.get('/api/movies/search', async (req, res) => {
    const q = String(req.query.q || req.query.keyword || '').trim();
    if (!q) {
      res.json({ items: [] });
      return;
    }
    try {
      const limit = Number(req.query.limit) || 12;
      const page = Number(req.query.page) || 1;
      const items = await movieApi.searchMovies(q, { limit, page });
      res.setHeader('Cache-Control', 'public, max-age=60');
      res.json({ items });
    } catch (err) {
      res.status(502).json({ error: err?.message || 'Không thể tìm phim lúc này.' });
    }
  });

  app.get('/api/movies/:slug', async (req, res) => {
    try {
      const detail = await movieApi.getMovieDetail(req.params.slug);
      res.setHeader('Cache-Control', 'public, max-age=180');
      res.json(detail);
    } catch (err) {
      const status = err?.message?.includes('Slug') ? 400 : 502;
      res.status(status).json({ error: err?.message || 'Không thể tải danh sách tập phim.' });
    }
  });

  // Check if a room exists before joining (e.g. to show passcode prompt)
  app.get('/api/rooms/:code', (req, res) => {
    const room = roomManager.getRoom(req.params.code);
    if (!room) {
      res.status(404).json({ error: 'Phòng không tồn tại hoặc đã đóng.' });
      return;
    }
    res.json({
      code: room.code,
      name: room.name,
      hasPasscode: Boolean(room.passcode),
      memberCount: room.members.size,
      streamTitle: room.playback.streamTitle,
    });
  });

  // Create a room over REST so share links can be generated immediately
  app.post('/api/rooms', (req, res) => {
    try {
      const room = roomManager.createRoom(req.body || {});
      res.status(201).json({
        code: room.code,
        name: room.name,
        hasPasscode: Boolean(room.passcode),
      });
    } catch (err) {
      res.status(400).json({ error: err.message || 'Không thể tạo phòng.' });
    }
  });

  // Optional SSRF-hardened HLS CORS proxy
  app.get('/api/hls-proxy', createHlsProxyHandler({ enabled: enableProxy }));

  // Static frontend assets — disable aggressive caching so deploys never mix old JS/CSS with new HTML
  app.use(
    express.static(PUBLIC_DIR, {
      maxAge: 0,
      etag: true,
      setHeaders(res) {
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      },
    })
  );

  // Support clean shareable URLs like /room/ABC123
  app.get('/room/:code', (_req, res) => {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
  });

  const server = http.createServer(app);
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;

  const wss = new WebSocketServer({
    server,
    path: '/ws',
    maxPayload: 32 * 1024,
    perMessageDeflate: false,
  });

  /** @type {Map<import('ws').WebSocket, { id: string, roomCode: string | null, isAlive: boolean }>} */
  const clients = new Map();

  function sendJson(ws, payload) {
    if (ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  }

  function broadcastRoom(roomCode, payload, excludeWs = null) {
    const encoded = JSON.stringify(payload);
    for (const [clientWs, meta] of clients.entries()) {
      if (meta.roomCode === roomCode && clientWs !== excludeWs && clientWs.readyState === clientWs.OPEN) {
        clientWs.send(encoded);
      }
    }
  }

  function formatTimestamp(sec) {
    const total = Math.max(0, Math.floor(sec || 0));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const pad = (n) => String(n).padStart(2, '0');
    return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
  }

  function detachFromCurrentRoom(ws, meta) {
    if (!meta.roomCode) return;
    const prevCode = meta.roomCode;
    meta.roomCode = null;
    const outcome = roomManager.leaveRoom(prevCode, meta.id);
    if (!outcome) return;

    const { room, removed, newHost } = outcome;
    const sysLeave = roomManager.addMessage(room, {
      type: 'system',
      text: `${removed.name} đã rời phòng.`,
    });
    if (sysLeave) {
      broadcastRoom(prevCode, { type: 'chat_message', message: sysLeave });
    }
    if (newHost) {
      const sysHost = roomManager.addMessage(room, {
        type: 'system',
        text: `${newHost.name} trở thành chủ phòng mới.`,
      });
      if (sysHost) {
        broadcastRoom(prevCode, { type: 'chat_message', message: sysHost });
      }
    }
    broadcastRoom(prevCode, {
      type: 'room_members',
      hostId: room.hostId,
      members: roomManager.serializeRoom(room).members,
    });
  }

  wss.on('connection', (ws, req) => {
    // Disable Nagle's algorithm so small sync frames flush immediately
    req?.socket?.setNoDelay?.(true);

    const meta = {
      id: crypto.randomUUID(),
      roomCode: null,
      isAlive: true,
    };
    clients.set(ws, meta);

    sendJson(ws, {
      type: 'welcome',
      memberId: meta.id,
      serverNowMs: Date.now(),
    });

    ws.on('pong', () => {
      meta.isAlive = true;
    });

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString('utf8'));
      } catch {
        sendJson(ws, { type: 'error', message: 'Gói tin không hợp lệ.' });
        return;
      }

      if (!msg || typeof msg.type !== 'string') {
        return;
      }

      if (msg.type === 'ping') {
        sendJson(ws, {
          type: 'pong',
          clientSentMs: typeof msg.clientSentMs === 'number' ? msg.clientSentMs : Date.now(),
          serverNowMs: Date.now(),
        });
        return;
      }

      try {
        switch (msg.type) {
          case 'join_room': {
            const code = normalizeRoomCode(msg.roomCode);
            detachFromCurrentRoom(ws, meta);
            const { room, member } = roomManager.joinRoom(code, {
              memberId: meta.id,
              displayName: msg.displayName,
              passcode: msg.passcode,
            });
            meta.roomCode = room.code;

            const sysJoin = roomManager.addMessage(room, {
              type: 'system',
              text: `${member.name} đã vào phòng.`,
            });

            sendJson(ws, {
              type: 'room_state',
              memberId: meta.id,
              room: roomManager.serializeRoom(room),
            });

            broadcastRoom(
              room.code,
              {
                type: 'room_members',
                hostId: room.hostId,
                members: roomManager.serializeRoom(room).members,
              },
              ws
            );
            if (sysJoin) {
              broadcastRoom(room.code, { type: 'chat_message', message: sysJoin }, ws);
            }
            break;
          }

          case 'leave_room': {
            detachFromCurrentRoom(ws, meta);
            sendJson(ws, { type: 'left_room' });
            break;
          }

          case 'sync_request': {
            if (!meta.roomCode) return;
            const room = roomManager.getRoom(meta.roomCode);
            if (!room) return;
            sendJson(ws, {
              type: 'playback_update',
              stateVersion: room.stateVersion,
              serverNowMs: Date.now(),
              playback: { ...room.playback },
              currentQueueId: room.currentQueueId,
              actorId: null,
              reason: 'resync',
            });
            break;
          }

          case 'playback_action': {
            if (!meta.roomCode) return;
            const room = roomManager.getRoom(meta.roomCode);
            if (!room) return;
            const actor = room.members.get(meta.id);
            const action = sanitizeText(msg.action, 24, 'update');

            const patch = {};
            if (action === 'play') {
              patch.isPlaying = true;
              if (typeof msg.anchorTime === 'number') patch.anchorTime = msg.anchorTime;
            } else if (action === 'pause') {
              patch.isPlaying = false;
              if (typeof msg.anchorTime === 'number') patch.anchorTime = msg.anchorTime;
            } else if (action === 'seek') {
              patch.anchorTime = msg.anchorTime;
              if (typeof msg.isPlaying === 'boolean') patch.isPlaying = msg.isPlaying;
            } else if (action === 'rate') {
              patch.playbackRate = msg.playbackRate;
            } else if (action === 'load_stream') {
              patch.streamUrl = msg.streamUrl;
              patch.streamTitle = msg.streamTitle;
              patch.movieSlug = msg.movieSlug || '';
              patch.serverName = msg.serverName || '';
              patch.episodeName = msg.episodeName || '';
              patch.useProxy = Boolean(msg.useProxy);
              patch.anchorTime = 0;
              patch.isPlaying = Boolean(msg.autoPlay);
              patch.queueId = null;
            } else if (action === 'toggle_proxy') {
              patch.useProxy = Boolean(msg.useProxy);
            } else {
              return;
            }

            const playback = roomManager.updatePlayback(room, meta.id, patch);

            broadcastRoom(room.code, {
              type: 'playback_update',
              stateVersion: room.stateVersion,
              serverNowMs: Date.now(),
              playback: { ...playback },
              currentQueueId: room.currentQueueId,
              actorId: meta.id,
              actorName: actor?.name || 'Thành viên',
              reason: action,
            });

            // Log notable actions in room chat
            let note = '';
            if (action === 'load_stream') {
              note = `${actor?.name || 'Thành viên'} đã đổi phim: ${playback.streamTitle}`;
            } else if (action === 'seek') {
              note = `${actor?.name || 'Thành viên'} đã tua tới ${formatTimestamp(playback.anchorTime)}`;
            } else if (action === 'rate') {
              note = `${actor?.name || 'Thành viên'} đổi tốc độ phát thành ${playback.playbackRate}x`;
            }
            if (note) {
              const sysMsg = roomManager.addMessage(room, { type: 'system', text: note });
              if (sysMsg) {
                broadcastRoom(room.code, { type: 'chat_message', message: sysMsg });
              }
            }
            break;
          }

          case 'queue_add': {
            if (!meta.roomCode) return;
            const room = roomManager.getRoom(meta.roomCode);
            if (!room) return;
            const hadStream = Boolean(room.playback.streamUrl);
            const item = roomManager.addQueueItem(room, meta.id, {
              title: msg.title,
              url: msg.url,
              useProxy: Boolean(msg.useProxy),
            });
            broadcastRoom(room.code, {
              type: 'queue_update',
              queue: room.queue,
              currentQueueId: room.currentQueueId,
            });
            if (!hadStream && room.playback.streamUrl) {
              broadcastRoom(room.code, {
                type: 'playback_update',
                stateVersion: room.stateVersion,
                serverNowMs: Date.now(),
                playback: { ...room.playback },
                currentQueueId: room.currentQueueId,
                actorId: meta.id,
                reason: 'load_stream',
              });
            }
            const actor = room.members.get(meta.id);
            const sysMsg = roomManager.addMessage(room, {
              type: 'system',
              text: `${actor?.name || 'Thành viên'} đã thêm "${item.title}" vào danh sách phát.`,
            });
            if (sysMsg) {
              broadcastRoom(room.code, { type: 'chat_message', message: sysMsg });
            }
            break;
          }

          case 'queue_remove': {
            if (!meta.roomCode) return;
            const room = roomManager.getRoom(meta.roomCode);
            if (!room) return;
            const ok = roomManager.removeQueueItem(room, meta.id, msg.itemId);
            if (ok) {
              broadcastRoom(room.code, {
                type: 'queue_update',
                queue: room.queue,
                currentQueueId: room.currentQueueId,
              });
            }
            break;
          }

          case 'queue_select': {
            if (!meta.roomCode) return;
            const room = roomManager.getRoom(meta.roomCode);
            if (!room) return;
            const item = roomManager.selectQueueItem(room, meta.id, msg.itemId, msg.autoPlay !== false);
            const actor = room.members.get(meta.id);
            broadcastRoom(room.code, {
              type: 'queue_update',
              queue: room.queue,
              currentQueueId: room.currentQueueId,
            });
            broadcastRoom(room.code, {
              type: 'playback_update',
              stateVersion: room.stateVersion,
              serverNowMs: Date.now(),
              playback: { ...room.playback },
              currentQueueId: room.currentQueueId,
              actorId: meta.id,
              actorName: actor?.name || 'Thành viên',
              reason: 'load_stream',
            });
            const sysMsg = roomManager.addMessage(room, {
              type: 'system',
              text: `${actor?.name || 'Thành viên'} đang chiếu "${item.title}".`,
            });
            if (sysMsg) {
              broadcastRoom(room.code, { type: 'chat_message', message: sysMsg });
            }
            break;
          }

          case 'update_settings': {
            if (!meta.roomCode) return;
            const room = roomManager.getRoom(meta.roomCode);
            if (!room) return;
            roomManager.updateSettings(room, meta.id, {
              hostControlOnly: msg.hostControlOnly,
              isPublic: msg.isPublic,
              name: msg.name,
            });
            broadcastRoom(room.code, {
              type: 'room_settings',
              hostControlOnly: room.hostControlOnly,
              isPublic: room.isPublic,
              name: room.name,
            });
            break;
          }

          case 'chat_send': {
            if (!meta.roomCode) return;
            const room = roomManager.getRoom(meta.roomCode);
            if (!room) return;
            const actor = room.members.get(meta.id);
            if (!actor) return;
            const saved = roomManager.addMessage(room, {
              type: 'chat',
              senderId: actor.id,
              senderName: actor.name,
              text: msg.text,
            });
            if (saved) {
              broadcastRoom(room.code, { type: 'chat_message', message: saved });
            }
            break;
          }

          case 'reaction': {
            if (!meta.roomCode) return;
            const room = roomManager.getRoom(meta.roomCode);
            if (!room) return;
            const actor = room.members.get(meta.id);
            if (!actor || !ALLOWED_REACTIONS.has(msg.emoji)) return;
            broadcastRoom(room.code, {
              type: 'reaction',
              emoji: msg.emoji,
              senderName: actor.name,
            });
            break;
          }

          default:
            break;
        }
      } catch (err) {
        sendJson(ws, {
          type: 'error',
          message: err?.message || 'Thao tác không thành công.',
        });
      }
    });

    ws.on('close', () => {
      detachFromCurrentRoom(ws, meta);
      clients.delete(ws);
    });
  });

  // Periodic WebSocket heartbeat keeps Render connections alive and cleans dead sockets
  const heartbeatTimer = setInterval(() => {
    for (const [ws, meta] of clients.entries()) {
      if (!meta.isAlive) {
        ws.terminate();
        continue;
      }
      meta.isAlive = false;
      ws.ping();
    }
  }, HEARTBEAT_INTERVAL_MS);
  heartbeatTimer.unref();

  const cleanupTimer = setInterval(() => {
    roomManager.pruneExpiredRooms();
  }, CLEANUP_INTERVAL_MS);
  cleanupTimer.unref();

  server.on('close', () => {
    clearInterval(heartbeatTimer);
    clearInterval(cleanupTimer);
    antiSleep.stop();
  });

  return { app, server, wss, roomManager, antiSleep };
}

// Start server directly when executed as main entrypoint
const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isDirectRun) {
  const port = Number(process.env.PORT) || 8080;
  const host = process.env.HOST || '0.0.0.0';
  const { server, antiSleep } = createAppServer();

  server.listen(port, host, () => {
    console.log(`Watch Together M3U8 server running at http://localhost:${port}`);
    if (antiSleep.start()) {
      const status = antiSleep.getStatus();
      console.log(
        `Anti-sleep keep-alive active: pinging ${status.pingUrl} every ${Math.round(status.intervalMs / 1000)}s`
      );
    }
  });

  const shutdown = () => {
    antiSleep.stop();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
