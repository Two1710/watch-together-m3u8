import crypto from 'node:crypto';
import {
  computeTargetTime,
  sanitizeMediaTime,
  sanitizePlaybackRate,
} from './syncMath.js';

const ROOM_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ROOM_CODE_LENGTH = 6;
const MAX_ROOMS = 200;
const MAX_MEMBERS_PER_ROOM = 100;
const MAX_CHAT_HISTORY = 120;
const MAX_QUEUE_ITEMS = 60;
const IDLE_ROOM_TTL_MS = 30 * 60 * 1000; // 30 minutes after last member leaves

export const DEMO_STREAMS = [
  {
    id: 'mux-demo',
    title: 'Mux Adaptive HLS Test (1080p)',
    url: 'https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8',
    useProxy: false,
  },
  {
    id: 'tears-of-steel',
    title: 'Tears of Steel (Open Movie HLS)',
    url: 'https://demo.unified-streaming.com/k8s/features/stable/video/tears-of-steel/tears-of-steel.ism/.m3u8',
    useProxy: false,
  },
  {
    id: 'apple-bipbop',
    title: 'Apple HLS fMP4 Multi-Track Demo',
    url: 'https://devstreaming-cdn.apple.com/videos/streaming/examples/img_bipbop_adv_example_fmp4/master.m3u8',
    useProxy: false,
  },
];

export function sanitizeText(value, maxLen, fallback = '') {
  if (typeof value !== 'string') return fallback;
  const cleaned = value.replace(/[\u0000-\u001F\u007F]/g, '').trim();
  if (!cleaned) return fallback;
  return cleaned.slice(0, maxLen);
}

const WRAPPER_URL_PARAM_KEYS = ['url', 'src', 'file', 'm3u8', 'stream', 'link', 'source'];

/**
 * Unwrap common embed-player URLs such as:
 *   https://player.phimapi.com/player/?url=https://a.kvp1226.com/.../index.m3u8
 * Returns the inner HTTP(S) stream URL when the outer URL is a player wrapper.
 */
export function unwrapStreamUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return '';
  let current = rawUrl.trim();
  if (!current || current.length > 2048) return '';

  for (let depth = 0; depth < 2; depth += 1) {
    let parsed;
    try {
      parsed = new URL(current);
    } catch {
      return '';
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return '';
    }
    // If outer pathname already points directly to an m3u8 playlist, stop unwrapping
    if (/\.m3u8?$/i.test(parsed.pathname)) {
      return parsed.toString();
    }

    let extracted = '';
    for (const key of WRAPPER_URL_PARAM_KEYS) {
      const val = parsed.searchParams.get(key);
      if (val && /^https?:\/\//i.test(val.trim())) {
        // Preserve inner query params if the wrapper passed an unencoded URL like ?url=https://...m3u8?a=1&b=2
        const rawQuery = parsed.search.slice(1);
        const unencodedMatch = rawQuery.match(new RegExp(`(?:^|&)${key}=(https?:\\/\\/.+)$`, 'i'));
        if (unencodedMatch && !/%3a%2f%2f/i.test(unencodedMatch[1])) {
          extracted = unencodedMatch[1].trim();
        } else {
          extracted = val.trim();
        }
        break;
      }
    }

    if (!extracted) {
      return parsed.toString();
    }
    current = extracted;
  }

  try {
    const finalParsed = new URL(current);
    if (finalParsed.protocol !== 'http:' && finalParsed.protocol !== 'https:') {
      return '';
    }
    return finalParsed.toString();
  } catch {
    return '';
  }
}

export function sanitizeStreamUrl(rawUrl) {
  return unwrapStreamUrl(rawUrl);
}

export function normalizeRoomCode(rawCode) {
  if (typeof rawCode !== 'string') return '';
  return rawCode.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, ROOM_CODE_LENGTH);
}

export class RoomManager {
  constructor() {
    /** @type {Map<string, object>} */
    this.rooms = new Map();
  }

  generateRoomCode() {
    for (let attempt = 0; attempt < 32; attempt += 1) {
      let code = '';
      const bytes = crypto.randomBytes(ROOM_CODE_LENGTH);
      for (let i = 0; i < ROOM_CODE_LENGTH; i += 1) {
        code += ROOM_CODE_ALPHABET[bytes[i] % ROOM_CODE_ALPHABET.length];
      }
      if (!this.rooms.has(code)) {
        return code;
      }
    }
    throw new Error('Không thể tạo mã phòng mới.');
  }

  createRoom({
    name,
    streamUrl,
    streamTitle,
    movieSlug = '',
    serverName = '',
    episodeName = '',
    useProxy = false,
    hostControlOnly = false,
    passcode = '',
    isPublic = false,
  } = {}) {
    this.pruneExpiredRooms();
    if (this.rooms.size >= MAX_ROOMS) {
      throw new Error('Số lượng phòng đang hoạt động đã đạt giới hạn máy chủ.');
    }

    const code = this.generateRoomCode();
    const now = Date.now();
    const safeUrl = sanitizeStreamUrl(streamUrl);
    const safeStreamTitle = sanitizeText(
      streamTitle,
      120,
      safeUrl ? 'Nguồn phát hiện tại' : ''
    );
    const initialQueue = safeUrl
      ? [
          {
            id: crypto.randomUUID(),
            title: safeStreamTitle || 'Tập 1',
            url: safeUrl,
            useProxy: Boolean(useProxy),
            addedBy: 'Hệ thống',
          },
        ]
      : [];

    const room = {
      code,
      name: sanitizeText(name, 80, `Phòng ${code}`),
      passcode: sanitizeText(passcode, 32, ''),
      isPublic: Boolean(isPublic),
      hostControlOnly: Boolean(hostControlOnly),
      hostId: null,
      createdAt: now,
      lastActiveAt: now,
      emptySince: now,
      stateVersion: 1,
      playback: {
        streamUrl: safeUrl,
        streamTitle: safeStreamTitle,
        movieSlug: sanitizeText(movieSlug, 160, ''),
        serverName: sanitizeText(serverName, 80, ''),
        episodeName: sanitizeText(episodeName, 80, ''),
        useProxy: Boolean(useProxy),
        isPlaying: false,
        anchorTime: 0,
        anchorServerMs: now,
        playbackRate: 1,
      },
      queue: initialQueue,
      currentQueueId: initialQueue[0]?.id || null,
      /** @type {Map<string, object>} */
      members: new Map(),
      messages: [],
    };

    this.rooms.set(code, room);
    return room;
  }

  getRoom(rawCode) {
    const code = normalizeRoomCode(rawCode);
    if (!code) return null;
    return this.rooms.get(code) || null;
  }

  listPublicRooms() {
    this.pruneExpiredRooms();
    const result = [];
    for (const room of this.rooms.values()) {
      if (!room.isPublic || room.members.size === 0) continue;
      result.push({
        code: room.code,
        name: room.name,
        hasPasscode: Boolean(room.passcode),
        memberCount: room.members.size,
        streamTitle: room.playback.streamTitle || 'Chưa chọn phim',
        isPlaying: room.playback.isPlaying,
      });
    }
    return result.sort((a, b) => b.memberCount - a.memberCount).slice(0, 20);
  }

  joinRoom(rawCode, { memberId, displayName, passcode = '' }) {
    const room = this.getRoom(rawCode);
    if (!room) {
      throw new Error('Không tìm thấy phòng với mã này.');
    }
    if (room.passcode && room.passcode !== sanitizeText(passcode, 32, '')) {
      throw new Error('Mật khẩu phòng không chính xác.');
    }
    if (room.members.size >= MAX_MEMBERS_PER_ROOM && !room.members.has(memberId)) {
      throw new Error('Phòng đã đầy.');
    }

    const now = Date.now();
    const safeName = sanitizeText(displayName, 32, `Khách ${memberId.slice(0, 4)}`);
    const member = {
      id: memberId,
      name: safeName,
      joinedAt: now,
      isHost: false,
    };

    room.members.set(memberId, member);
    room.emptySince = null;
    room.lastActiveAt = now;

    if (!room.hostId || !room.members.has(room.hostId)) {
      room.hostId = memberId;
    }
    this.syncHostFlags(room);

    return { room, member };
  }

  leaveRoom(rawCode, memberId) {
    const room = this.getRoom(rawCode);
    if (!room) return null;

    const removed = room.members.get(memberId);
    if (!removed) return null;

    room.members.delete(memberId);
    room.lastActiveAt = Date.now();

    let newHost = null;
    if (room.hostId === memberId) {
      // Transfer host role to the earliest-joined remaining member
      const next = [...room.members.values()].sort((a, b) => a.joinedAt - b.joinedAt)[0];
      room.hostId = next ? next.id : null;
      newHost = next || null;
    }
    this.syncHostFlags(room);

    if (room.members.size === 0) {
      room.emptySince = Date.now();
      // Pause playback when everyone leaves so returning later doesn't drift to EOF
      if (room.playback.isPlaying) {
        const now = Date.now();
        room.playback.anchorTime = computeTargetTime(room.playback, now);
        room.playback.anchorServerMs = now;
        room.playback.isPlaying = false;
        room.stateVersion += 1;
      }
    }

    return { room, removed, newHost };
  }

  syncHostFlags(room) {
    for (const member of room.members.values()) {
      member.isHost = member.id === room.hostId;
    }
  }

  canControlPlayback(room, memberId) {
    if (!room.members.has(memberId)) return false;
    if (!room.hostControlOnly) return true;
    return room.hostId === memberId;
  }

  updatePlayback(room, memberId, patch) {
    if (!this.canControlPlayback(room, memberId)) {
      throw new Error('Phòng đang bật chế độ chỉ chủ phòng được điều khiển.');
    }

    const now = Date.now();
    const currentPos = computeTargetTime(room.playback, now);

    if (patch.streamUrl !== undefined) {
      const nextUrl = sanitizeStreamUrl(patch.streamUrl);
      if (!nextUrl) {
        throw new Error('Link m3u8 không hợp lệ (cần bắt đầu bằng http:// hoặc https://).');
      }
      room.playback.streamUrl = nextUrl;
      room.playback.streamTitle = sanitizeText(patch.streamTitle, 120, 'Nguồn phát hiện tại');
      room.playback.movieSlug = sanitizeText(patch.movieSlug, 160, '');
      room.playback.serverName = sanitizeText(patch.serverName, 80, '');
      room.playback.episodeName = sanitizeText(patch.episodeName, 80, '');
      room.playback.useProxy = Boolean(patch.useProxy);
      room.playback.anchorTime = sanitizeMediaTime(patch.anchorTime ?? 0);
      room.playback.anchorServerMs = now;
      room.playback.isPlaying = Boolean(patch.isPlaying);
      room.playback.playbackRate = sanitizePlaybackRate(patch.playbackRate ?? 1);
      if (patch.queueId !== undefined) {
        room.currentQueueId = patch.queueId || null;
      }
    } else {
      const nextTime =
        patch.anchorTime !== undefined ? sanitizeMediaTime(patch.anchorTime) : currentPos;
      const nextPlaying =
        patch.isPlaying !== undefined ? Boolean(patch.isPlaying) : room.playback.isPlaying;
      const nextRate =
        patch.playbackRate !== undefined
          ? sanitizePlaybackRate(patch.playbackRate)
          : room.playback.playbackRate;

      room.playback.anchorTime = nextTime;
      room.playback.anchorServerMs = now;
      room.playback.isPlaying = nextPlaying;
      room.playback.playbackRate = nextRate;
      if (patch.useProxy !== undefined) {
        room.playback.useProxy = Boolean(patch.useProxy);
      }
    }

    room.stateVersion += 1;
    room.lastActiveAt = now;
    return room.playback;
  }

  updateSettings(room, memberId, { hostControlOnly, isPublic, name }) {
    if (room.hostId !== memberId) {
      throw new Error('Chỉ chủ phòng mới có thể thay đổi cài đặt phòng.');
    }
    if (typeof hostControlOnly === 'boolean') {
      room.hostControlOnly = hostControlOnly;
    }
    if (typeof isPublic === 'boolean') {
      room.isPublic = isPublic;
    }
    if (typeof name === 'string') {
      room.name = sanitizeText(name, 80, room.name);
    }
    room.lastActiveAt = Date.now();
  }

  addQueueItem(room, memberId, { title, url, useProxy = false }) {
    if (!this.canControlPlayback(room, memberId)) {
      throw new Error('Chỉ chủ phòng mới có thể thêm phim vào danh sách phát.');
    }
    if (room.queue.length >= MAX_QUEUE_ITEMS) {
      throw new Error(`Danh sách phát tối đa ${MAX_QUEUE_ITEMS} mục.`);
    }
    const safeUrl = sanitizeStreamUrl(url);
    if (!safeUrl) {
      throw new Error('Link m3u8 không hợp lệ.');
    }
    const member = room.members.get(memberId);
    const item = {
      id: crypto.randomUUID(),
      title: sanitizeText(title, 120, `Nguồn #${room.queue.length + 1}`),
      url: safeUrl,
      useProxy: Boolean(useProxy),
      addedBy: member?.name || 'Thành viên',
    };
    room.queue.push(item);

    // If room currently has no stream loaded, auto-load this first item
    if (!room.playback.streamUrl) {
      room.currentQueueId = item.id;
      room.playback.streamUrl = item.url;
      room.playback.streamTitle = item.title;
      room.playback.useProxy = item.useProxy;
      room.playback.anchorTime = 0;
      room.playback.anchorServerMs = Date.now();
      room.playback.isPlaying = false;
      room.stateVersion += 1;
    }
    room.lastActiveAt = Date.now();
    return item;
  }

  removeQueueItem(room, memberId, itemId) {
    if (!this.canControlPlayback(room, memberId)) {
      throw new Error('Chỉ chủ phòng mới có thể xóa mục khỏi danh sách phát.');
    }
    const index = room.queue.findIndex((entry) => entry.id === itemId);
    if (index === -1) return false;
    room.queue.splice(index, 1);
    if (room.currentQueueId === itemId) {
      room.currentQueueId = null;
    }
    room.lastActiveAt = Date.now();
    return true;
  }

  selectQueueItem(room, memberId, itemId, autoPlay = true) {
    if (!this.canControlPlayback(room, memberId)) {
      throw new Error('Chỉ chủ phòng mới có thể chuyển tập.');
    }
    const item = room.queue.find((entry) => entry.id === itemId);
    if (!item) {
      throw new Error('Không tìm thấy mục trong danh sách phát.');
    }
    this.updatePlayback(room, memberId, {
      streamUrl: item.url,
      streamTitle: item.title,
      useProxy: item.useProxy,
      anchorTime: 0,
      isPlaying: autoPlay,
      queueId: item.id,
    });
    return item;
  }

  addMessage(room, { type = 'chat', senderId = null, senderName = 'Hệ thống', text }) {
    const safeText = sanitizeText(text, 500, '');
    if (!safeText) return null;

    const msg = {
      id: crypto.randomUUID(),
      type,
      senderId,
      senderName: sanitizeText(senderName, 32, 'Hệ thống'),
      text: safeText,
      timestamp: Date.now(),
    };

    room.messages.push(msg);
    if (room.messages.length > MAX_CHAT_HISTORY) {
      room.messages.splice(0, room.messages.length - MAX_CHAT_HISTORY);
    }
    room.lastActiveAt = Date.now();
    return msg;
  }

  serializeRoom(room) {
    return {
      code: room.code,
      name: room.name,
      hasPasscode: Boolean(room.passcode),
      isPublic: room.isPublic,
      hostControlOnly: room.hostControlOnly,
      hostId: room.hostId,
      stateVersion: room.stateVersion,
      serverNowMs: Date.now(),
      playback: { ...room.playback },
      queue: room.queue.map((item) => ({ ...item })),
      currentQueueId: room.currentQueueId,
      members: [...room.members.values()].map((m) => ({
        id: m.id,
        name: m.name,
        isHost: m.isHost,
      })),
      messages: room.messages.slice(-60),
    };
  }

  pruneExpiredRooms(now = Date.now()) {
    for (const [code, room] of this.rooms.entries()) {
      if (room.members.size === 0 && room.emptySince && now - room.emptySince > IDLE_ROOM_TTL_MS) {
        this.rooms.delete(code);
      }
    }
  }
}
