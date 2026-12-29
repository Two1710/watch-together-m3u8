import { computeTargetTime, evaluateDriftCorrection } from '/js/syncMath.js?v=4';
import { HlsCinemaPlayer, unwrapStreamUrl } from '/js/player.js?v=4';
import { RoomSyncClient } from '/js/sync.js?v=4';

const STORAGE_NAME_KEY = 'rapchung_display_name';

const el = {
  toastContainer: document.getElementById('toastContainer'),
  lobbyView: document.getElementById('lobbyView'),
  roomView: document.getElementById('roomView'),
  lobbyConnectionStatus: document.getElementById('lobbyConnectionStatus'),

  // Lobby mode switcher
  modeButtons: document.querySelectorAll('.mode-btn'),
  createRoomForm: document.getElementById('createRoomForm'),
  createRoomName: document.getElementById('createRoomName'),
  createDisplayName: document.getElementById('createDisplayName'),
  createStreamUrl: document.getElementById('createStreamUrl'),
  createRoomBtn: document.getElementById('createRoomBtn'),

  joinRoomForm: document.getElementById('joinRoomForm'),
  joinDisplayName: document.getElementById('joinDisplayName'),
  joinRoomCode: document.getElementById('joinRoomCode'),
  joinRoomPreview: document.getElementById('joinRoomPreview'),
  joinRoomBtn: document.getElementById('joinRoomBtn'),

  // Room header
  leaveRoomBtn: document.getElementById('leaveRoomBtn'),
  roomTitleDisplay: document.getElementById('roomTitleDisplay'),
  roomCodeDisplay: document.getElementById('roomCodeDisplay'),
  copyInviteBtn: document.getElementById('copyInviteBtn'),
  syncStatusPill: document.getElementById('syncStatusPill'),
  resyncBtn: document.getElementById('resyncBtn'),
  theaterModeBtn: document.getElementById('theaterModeBtn'),
  roomWorkspace: document.getElementById('roomWorkspace'),

  // Player
  videoPlayer: document.getElementById('videoPlayer'),
  reactionOverlay: document.getElementById('reactionOverlay'),
  emptyStreamOverlay: document.getElementById('emptyStreamOverlay'),
  autoplayOverlay: document.getElementById('autoplayOverlay'),
  unlockAutoplayBtn: document.getElementById('unlockAutoplayBtn'),
  playerErrorBanner: document.getElementById('playerErrorBanner'),
  playerErrorText: document.getElementById('playerErrorText'),
  retryWithProxyBtn: document.getElementById('retryWithProxyBtn'),

  // Toolbar
  loadStreamForm: document.getElementById('loadStreamForm'),
  roomStreamUrlInput: document.getElementById('roomStreamUrlInput'),
  loadNowBtn: document.getElementById('loadNowBtn'),
  qualitySelect: document.getElementById('qualitySelect'),
  audioTrackWrap: document.getElementById('audioTrackWrap'),
  audioTrackSelect: document.getElementById('audioTrackSelect'),
  rateSelect: document.getElementById('rateSelect'),
  subtitleFileInput: document.getElementById('subtitleFileInput'),
  clearSubtitleBtn: document.getElementById('clearSubtitleBtn'),

  // Sidebar
  tabButtons: document.querySelectorAll('.tab-btn'),
  tabPanels: {
    chat: document.getElementById('tabChat'),
    members: document.getElementById('tabMembers'),
  },
  memberCountBadge: document.getElementById('memberCountBadge'),
  chatMessages: document.getElementById('chatMessages'),
  chatForm: document.getElementById('chatForm'),
  chatInput: document.getElementById('chatInput'),
  membersList: document.getElementById('membersList'),
};

const state = {
  proxyEnabled: true,
  room: null,
  memberId: null,
  suppressLocalEventsUntil: 0,
  lastSeekBroadcastAt: 0,
  driftTimer: null,
  rttMs: null,
};

function showToast(message, { error = false } = {}) {
  const node = document.createElement('div');
  node.className = `toast${error ? ' error' : ''}`;
  node.textContent = message;
  el.toastContainer.appendChild(node);
  window.setTimeout(() => node.remove(), 3200);
}

function saveDisplayName(name) {
  const clean = name.trim();
  if (!clean) return;
  try {
    localStorage.setItem(STORAGE_NAME_KEY, clean);
  } catch {
    // Ignore storage quota / private mode
  }
  el.createDisplayName.value = clean;
  el.joinDisplayName.value = clean;
}

function restoreDisplayName() {
  try {
    const saved = localStorage.getItem(STORAGE_NAME_KEY);
    if (saved) {
      el.createDisplayName.value = saved;
      el.joinDisplayName.value = saved;
    }
  } catch {
    // Ignore
  }
}

function setLobbyMode(mode) {
  el.modeButtons.forEach((btn) => {
    const active = btn.dataset.mode === mode;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });
  el.createRoomForm.classList.toggle('active', mode === 'create');
  el.joinRoomForm.classList.toggle('active', mode === 'join');
}

function suppressLocalEvents(ms = 650) {
  state.suppressLocalEventsUntil = Math.max(state.suppressLocalEventsUntil, Date.now() + ms);
}

function isSuppressingLocalEvents() {
  return Date.now() < state.suppressLocalEventsUntil;
}

function setSyncPill(text, tone = 'neutral') {
  el.syncStatusPill.textContent = text;
  el.syncStatusPill.className = `status-pill status-${tone}`;
}

function formatClockTime(ts) {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function extractRoomCodeFromLocation() {
  const match = window.location.pathname.match(/^\/room\/([A-Za-z0-9]{4,8})$/i);
  if (match) return match[1].toUpperCase();
  const params = new URLSearchParams(window.location.search);
  const q = params.get('room');
  return q ? q.trim().toUpperCase().slice(0, 6) : '';
}

function updateBrowserUrl(roomCode) {
  const targetPath = roomCode ? `/room/${roomCode}` : '/';
  if (window.location.pathname !== targetPath || window.location.search) {
    window.history.replaceState({}, '', targetPath);
  }
}

// ================= PLAYER & SYNC =================

const player = new HlsCinemaPlayer(el.videoPlayer, {
  onLevelsChange(levels) {
    el.qualitySelect.innerHTML = '';
    const autoOpt = document.createElement('option');
    autoOpt.value = '-1';
    autoOpt.textContent = 'Tự động';
    el.qualitySelect.appendChild(autoOpt);

    for (const lvl of levels) {
      const opt = document.createElement('option');
      opt.value = String(lvl.index);
      opt.textContent = lvl.label;
      el.qualitySelect.appendChild(opt);
    }
    el.qualitySelect.disabled = levels.length === 0;
  },

  onAudioTracksChange(tracks) {
    if (tracks.length <= 1) {
      el.audioTrackWrap.classList.add('hidden');
      return;
    }
    el.audioTrackWrap.classList.remove('hidden');
    el.audioTrackSelect.innerHTML = '';
    for (const t of tracks) {
      const opt = document.createElement('option');
      opt.value = String(t.index);
      opt.textContent = t.name;
      el.audioTrackSelect.appendChild(opt);
    }
  },

  onReady() {
    if (state.room?.playback?.streamUrl) {
      applyAuthoritativePlayback(state.room.playback, { forceSeek: true, allowSourceLoad: false });
    }
  },

  onAutoProxyFallback() {
    if (!state.proxyEnabled) return;
    showToast('Nguồn bị chặn CORS — đang tự chuyển qua Proxy…');
  },

  onError({ message, suggestProxy }) {
    el.playerErrorText.textContent = message;
    el.playerErrorBanner.classList.remove('hidden');
    el.retryWithProxyBtn.classList.toggle('hidden', !(suggestProxy && state.proxyEnabled));
  },

  onErrorClear() {
    el.playerErrorBanner.classList.add('hidden');
  },
});

const syncClient = new RoomSyncClient({
  onConnectionChange(status) {
    if (status === 'connected') {
      el.lobbyConnectionStatus.textContent = 'Sẵn sàng';
      el.lobbyConnectionStatus.className = 'status-pill status-ok';
      if (state.room) {
        setSyncPill('Đã kết nối lại…', 'warn');
      }
    } else {
      el.lobbyConnectionStatus.textContent = 'Đang kết nối lại…';
      el.lobbyConnectionStatus.className = 'status-pill status-err';
      if (state.room) {
        setSyncPill('Mất kết nối…', 'err');
      }
    }
  },

  onClockSample({ rttMs }) {
    state.rttMs = rttMs;
    if (state.room && syncClient.connected) {
      setSyncPill(`Đã đồng bộ · ${rttMs}ms`, 'ok');
    }
  },

  onMessage(msg) {
    switch (msg.type) {
      case 'room_state':
        enterRoomState(msg.memberId, msg.room);
        break;

      case 'playback_update':
        if (!state.room) return;
        state.room.stateVersion = msg.stateVersion;
        state.room.playback = msg.playback;
        applyAuthoritativePlayback(msg.playback, {
          forceSeek: msg.reason === 'seek' || msg.reason === 'load_stream' || msg.reason === 'resync',
          allowSourceLoad: true,
        });
        break;

      case 'room_members':
        if (!state.room) return;
        state.room.hostId = msg.hostId;
        state.room.members = msg.members;
        renderMembers();
        break;

      case 'chat_message':
        if (!state.room) return;
        state.room.messages.push(msg.message);
        appendChatMessage(msg.message);
        break;

      case 'reaction':
        spawnFloatingReaction(msg.emoji);
        break;

      case 'left_room':
        exitToLobby();
        break;

      case 'error':
        showToast(msg.message || 'Đã xảy ra lỗi.', { error: true });
        break;

      default:
        break;
    }
  },
});

// ================= PLAYBACK SYNC =================

async function applyAuthoritativePlayback(playback, { forceSeek = false, allowSourceLoad = true } = {}) {
  if (!playback) return;

  if (!playback.streamUrl) {
    el.emptyStreamOverlay.classList.remove('hidden');
    el.autoplayOverlay.classList.add('hidden');
    player.clearSource();
    return;
  }

  el.emptyStreamOverlay.classList.add('hidden');

  const sourceChanged =
    playback.streamUrl !== player.currentUrl ||
    (Boolean(playback.useProxy) && !player.currentUseProxy);

  const serverNowMs = syncClient.getEstimatedServerNowMs();
  const targetTime = computeTargetTime(playback, serverNowMs);

  if (sourceChanged && allowSourceLoad) {
    suppressLocalEvents(800);
    el.roomStreamUrlInput.value = playback.streamUrl;
    player.load(playback.streamUrl, {
      useProxy: playback.useProxy,
      startPosition: targetTime,
    });
    return;
  }

  const video = el.videoPlayer;
  const baseRate = playback.playbackRate || 1;
  el.rateSelect.value = String(baseRate);
  if ('preservesPitch' in video) video.preservesPitch = true;
  if ('webkitPreservesPitch' in video) video.webkitPreservesPitch = true;

  const decision = evaluateDriftCorrection({
    localTime: Number.isFinite(video.currentTime) ? video.currentTime : 0,
    targetTime,
    baseRate,
    isPlaying: playback.isPlaying,
    forceSeek,
  });

  if (decision.action === 'seek') {
    suppressLocalEvents(420);
    if (video.readyState >= 1) {
      const safeSeek = Number.isFinite(video.duration)
        ? Math.min(decision.targetTime, Math.max(0, video.duration - 0.1))
        : decision.targetTime;
      video.currentTime = Math.max(0, safeSeek);
    }
    video.playbackRate = baseRate;
  } else if (decision.action === 'rate') {
    video.playbackRate = decision.adjustedRate;
    setSyncPill(`Đang bắt kịp (${decision.driftSec > 0 ? '+' : ''}${decision.driftSec.toFixed(2)}s)`, 'warn');
  } else {
    if (video.playbackRate !== baseRate) {
      video.playbackRate = baseRate;
    }
    if (syncClient.connected) {
      const rttLabel = state.rttMs !== null ? ` · ${state.rttMs}ms` : '';
      setSyncPill(`Đã đồng bộ${rttLabel}`, 'ok');
    }
  }

  if (playback.isPlaying) {
    if (video.paused) {
      suppressLocalEvents(420);
      try {
        await video.play();
        el.autoplayOverlay.classList.add('hidden');
      } catch {
        el.autoplayOverlay.classList.remove('hidden');
      }
    }
  } else {
    el.autoplayOverlay.classList.add('hidden');
    if (!video.paused) {
      suppressLocalEvents(420);
      video.pause();
    }
  }
}

function startDriftWatchdog() {
  stopDriftWatchdog();
  state.driftTimer = window.setInterval(() => {
    if (!state.room || !state.room.playback?.streamUrl) return;
    if (!el.videoPlayer || el.videoPlayer.readyState < 2 || el.videoPlayer.seeking) return;
    applyAuthoritativePlayback(state.room.playback, { forceSeek: false, allowSourceLoad: false });
  }, 500);
}

function stopDriftWatchdog() {
  if (state.driftTimer) {
    window.clearInterval(state.driftTimer);
    state.driftTimer = null;
  }
}

// ================= ROOM RENDERERS =================

function enterRoomState(memberId, room) {
  state.memberId = memberId;
  state.room = room;

  el.lobbyView.classList.add('hidden');
  el.roomView.classList.remove('hidden');
  updateBrowserUrl(room.code);

  el.roomTitleDisplay.textContent = room.name;
  el.roomCodeDisplay.textContent = room.code;
  el.roomStreamUrlInput.value = room.playback.streamUrl || '';

  renderMembers();
  renderChatHistory();

  applyAuthoritativePlayback(room.playback, { forceSeek: true, allowSourceLoad: true });
  startDriftWatchdog();
}

function exitToLobby() {
  stopDriftWatchdog();
  player.clearSource();
  player.clearSubtitle();
  el.clearSubtitleBtn.classList.add('hidden');
  state.room = null;
  updateBrowserUrl('');
  el.roomView.classList.add('hidden');
  el.lobbyView.classList.remove('hidden');
}

function renderMembers() {
  if (!state.room) return;
  el.memberCountBadge.textContent = String(state.room.members.length);
  el.membersList.innerHTML = '';

  for (const m of state.room.members) {
    const row = document.createElement('div');
    row.className = 'member-row';

    const left = document.createElement('span');
    left.textContent = m.id === state.memberId ? `${m.name} (Bạn)` : m.name;
    row.appendChild(left);

    if (m.isHost) {
      const badge = document.createElement('span');
      badge.className = 'host-tag';
      badge.textContent = 'Chủ phòng';
      row.appendChild(badge);
    }

    el.membersList.appendChild(row);
  }
}

function renderChatHistory() {
  el.chatMessages.innerHTML = '';
  for (const m of state.room?.messages || []) {
    appendChatMessage(m, false);
  }
  el.chatMessages.scrollTop = el.chatMessages.scrollHeight;
}

function appendChatMessage(msg, autoScroll = true) {
  const item = document.createElement('div');
  if (msg.type === 'system') {
    item.className = 'chat-msg system';
    item.textContent = msg.text;
  } else {
    item.className = 'chat-msg';
    const head = document.createElement('div');
    head.className = 'chat-msg-head';

    const author = document.createElement('span');
    author.className = 'chat-author';
    author.textContent = msg.senderName;

    const time = document.createElement('span');
    time.className = 'chat-time';
    time.textContent = formatClockTime(msg.timestamp);

    head.appendChild(author);
    head.appendChild(time);

    const body = document.createElement('div');
    body.textContent = msg.text;

    item.appendChild(head);
    item.appendChild(body);
  }

  el.chatMessages.appendChild(item);
  if (autoScroll) {
    el.chatMessages.scrollTop = el.chatMessages.scrollHeight;
  }
}

function spawnFloatingReaction(emoji) {
  const node = document.createElement('span');
  node.className = 'floating-reaction';
  node.textContent = emoji;
  node.style.left = `${12 + Math.random() * 74}%`;
  el.reactionOverlay.appendChild(node);
  window.setTimeout(() => node.remove(), 2350);
}

async function checkRoomMetadata(code) {
  const clean = code.trim().toUpperCase();
  if (clean.length < 6) {
    el.joinRoomPreview.classList.add('hidden');
    return;
  }
  try {
    const res = await fetch(`/api/rooms/${encodeURIComponent(clean)}`);
    if (!res.ok) {
      el.joinRoomPreview.textContent = 'Không tìm thấy phòng này hoặc phòng đã đóng.';
      el.joinRoomPreview.classList.remove('hidden');
      return;
    }
    const info = await res.json();
    el.joinRoomPreview.textContent = `Phòng "${info.name}" · ${info.memberCount} người đang xem`;
    el.joinRoomPreview.classList.remove('hidden');
  } catch {
    el.joinRoomPreview.classList.add('hidden');
  }
}

async function loadBootstrapFlags() {
  try {
    const res = await fetch('/api/bootstrap');
    if (!res.ok) return;
    const data = await res.json();
    state.proxyEnabled = Boolean(data.proxyEnabled);
  } catch {
    // Non-fatal
  }
}

// ================= EVENTS =================

el.modeButtons.forEach((btn) => {
  btn.addEventListener('click', () => setLobbyMode(btn.dataset.mode));
});

el.createRoomForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const roomName = el.createRoomName.value.trim();
  const displayName = el.createDisplayName.value.trim();
  const rawUrl = el.createStreamUrl.value.trim();

  if (!roomName || !displayName || !rawUrl) {
    showToast('Vui lòng nhập đủ tên phòng, tên người dùng và link video.', { error: true });
    return;
  }

  const cleanedUrl = unwrapStreamUrl(rawUrl);
  if (cleanedUrl && cleanedUrl !== rawUrl) {
    el.createStreamUrl.value = cleanedUrl;
    showToast('Đã tự tách link .m3u8 từ link player.');
  }

  saveDisplayName(displayName);
  el.createRoomBtn.disabled = true;

  try {
    const res = await fetch('/api/rooms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: roomName,
        streamUrl: cleanedUrl,
        streamTitle: roomName,
      }),
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.error || 'Không thể tạo phòng.');
    }
    syncClient.joinRoom(data.code, displayName, '');
  } catch (err) {
    showToast(err.message || 'Lỗi tạo phòng.', { error: true });
  } finally {
    el.createRoomBtn.disabled = false;
  }
});

el.joinRoomForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const displayName = el.joinDisplayName.value.trim();
  const code = el.joinRoomCode.value.trim().toUpperCase();
  if (!displayName || code.length < 4) {
    showToast('Vui lòng nhập tên người dùng và mã phòng hợp lệ.', { error: true });
    return;
  }
  saveDisplayName(displayName);
  syncClient.joinRoom(code, displayName, '');
});

el.joinRoomCode.addEventListener('input', () => {
  const clean = el.joinRoomCode.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
  el.joinRoomCode.value = clean;
  if (clean.length === 6) {
    checkRoomMetadata(clean);
  } else {
    el.joinRoomPreview.classList.add('hidden');
  }
});

el.leaveRoomBtn.addEventListener('click', () => {
  syncClient.leaveRoom();
  exitToLobby();
});

el.copyInviteBtn.addEventListener('click', async () => {
  if (!state.room) return;
  const inviteUrl = `${window.location.origin}/room/${state.room.code}`;
  try {
    await navigator.clipboard.writeText(inviteUrl);
    showToast(`Đã sao chép link mời phòng ${state.room.code}`);
  } catch {
    window.prompt('Sao chép link mời phòng:', inviteUrl);
  }
});

el.resyncBtn.addEventListener('click', () => {
  if (!state.room) return;
  setSyncPill('Đang đồng bộ…', 'warn');
  syncClient.send({ type: 'sync_request' });
});

el.theaterModeBtn.addEventListener('click', () => {
  const isTheater = el.roomWorkspace.classList.toggle('theater-mode');
  el.theaterModeBtn.textContent = isTheater ? 'Thu gọn' : 'Rạp rộng';
});

el.unlockAutoplayBtn.addEventListener('click', async () => {
  el.autoplayOverlay.classList.add('hidden');
  if (state.room?.playback) {
    await applyAuthoritativePlayback(state.room.playback, { forceSeek: true, allowSourceLoad: false });
  }
});

el.retryWithProxyBtn.addEventListener('click', () => {
  if (!state.room?.playback?.streamUrl) return;
  syncClient.send({ type: 'playback_action', action: 'toggle_proxy', useProxy: true });
  showToast('Đang tải lại nguồn qua Proxy CORS.');
});

// Video sync broadcasts
el.videoPlayer.addEventListener('play', () => {
  if (!state.room || isSuppressingLocalEvents()) return;
  syncClient.send({ type: 'playback_action', action: 'play', anchorTime: el.videoPlayer.currentTime });
});

el.videoPlayer.addEventListener('pause', () => {
  if (!state.room || isSuppressingLocalEvents() || el.videoPlayer.seeking) return;
  syncClient.send({ type: 'playback_action', action: 'pause', anchorTime: el.videoPlayer.currentTime });
});

el.videoPlayer.addEventListener('seeked', () => {
  if (!state.room || isSuppressingLocalEvents()) return;
  const now = Date.now();
  if (now - state.lastSeekBroadcastAt < 150) return;
  state.lastSeekBroadcastAt = now;
  syncClient.send({
    type: 'playback_action',
    action: 'seek',
    anchorTime: el.videoPlayer.currentTime,
    isPlaying: !el.videoPlayer.paused,
  });
});

// Immediately snap back into room lockstep right after a network buffering stall ends
el.videoPlayer.addEventListener('waiting', () => {
  if (state.room?.playback?.isPlaying) {
    state.wasBuffering = true;
    setSyncPill('Đang đệm video…', 'warn');
  }
});

el.videoPlayer.addEventListener('playing', () => {
  if (state.wasBuffering && state.room?.playback) {
    state.wasBuffering = false;
    applyAuthoritativePlayback(state.room.playback, { forceSeek: false, allowSourceLoad: false });
  }
});

// Toolbar controls
el.loadStreamForm.addEventListener('submit', (event) => {
  event.preventDefault();
  if (!state.room) return;
  const rawUrl = el.roomStreamUrlInput.value.trim();
  if (!rawUrl) return;
  const url = unwrapStreamUrl(rawUrl);
  if (url && url !== rawUrl) {
    el.roomStreamUrlInput.value = url;
    showToast('Đã tự tách link .m3u8 từ link player.');
  }
  syncClient.send({
    type: 'playback_action',
    action: 'load_stream',
    streamUrl: url,
    streamTitle: state.room.name,
    useProxy: false,
    autoPlay: true,
  });
});

el.qualitySelect.addEventListener('change', () => {
  player.setQualityLevel(Number(el.qualitySelect.value));
});

el.audioTrackSelect.addEventListener('change', () => {
  player.setAudioTrack(Number(el.audioTrackSelect.value));
});

el.rateSelect.addEventListener('change', () => {
  if (!state.room) return;
  syncClient.send({ type: 'playback_action', action: 'rate', playbackRate: Number(el.rateSelect.value) });
});

el.subtitleFileInput.addEventListener('change', async () => {
  const file = el.subtitleFileInput.files?.[0];
  if (!file) return;
  try {
    await player.loadSubtitleFile(file);
    el.clearSubtitleBtn.classList.remove('hidden');
    showToast(`Đã nạp phụ đề: ${file.name}`);
  } catch {
    showToast('Không thể đọc tệp phụ đề này.', { error: true });
  } finally {
    el.subtitleFileInput.value = '';
  }
});

el.clearSubtitleBtn.addEventListener('click', () => {
  player.clearSubtitle();
  el.clearSubtitleBtn.classList.add('hidden');
  showToast('Đã tắt phụ đề.');
});

// Sidebar tabs
el.tabButtons.forEach((btn) => {
  btn.addEventListener('click', () => {
    const target = btn.dataset.tab;
    el.tabButtons.forEach((b) => {
      const active = b.dataset.tab === target;
      b.classList.toggle('active', active);
      b.setAttribute('aria-selected', String(active));
    });
    Object.entries(el.tabPanels).forEach(([key, panel]) => {
      panel.classList.toggle('active', key === target);
    });
  });
});

// Chat & reactions
el.chatForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const text = el.chatInput.value.trim();
  if (!text || !state.room) return;
  syncClient.send({ type: 'chat_send', text });
  el.chatInput.value = '';
});

document.querySelectorAll('.reaction-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    if (!state.room) return;
    syncClient.send({ type: 'reaction', emoji: btn.dataset.emoji });
  });
});

// Keyboard shortcuts
window.addEventListener('keydown', (event) => {
  if (!state.room) return;
  const tag = event.target?.tagName?.toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select' || event.target?.isContentEditable) {
    return;
  }

  const video = el.videoPlayer;
  switch (event.key.toLowerCase()) {
    case ' ':
      event.preventDefault();
      if (video.paused) {
        video.play().catch(() => {});
      } else {
        video.pause();
      }
      break;
    case 'arrowright':
      event.preventDefault();
      if (Number.isFinite(video.currentTime)) {
        video.currentTime = Math.min(video.duration || Infinity, video.currentTime + 5);
      }
      break;
    case 'arrowleft':
      event.preventDefault();
      if (Number.isFinite(video.currentTime)) {
        video.currentTime = Math.max(0, video.currentTime - 5);
      }
      break;
    case 'm':
      video.muted = !video.muted;
      break;
    case 'f':
      if (document.fullscreenElement) {
        document.exitFullscreen().catch(() => {});
      } else {
        video.requestFullscreen?.().catch(() => {});
      }
      break;
    case 't':
      el.theaterModeBtn.click();
      break;
    default:
      break;
  }
});

// ================= INIT =================
restoreDisplayName();
loadBootstrapFlags();
syncClient.connect();

const initialRoomCode = extractRoomCodeFromLocation();
if (initialRoomCode) {
  setLobbyMode('join');
  el.joinRoomCode.value = initialRoomCode;
  checkRoomMetadata(initialRoomCode);
  if (el.joinDisplayName.value.trim()) {
    el.joinRoomBtn.focus();
  } else {
    el.joinDisplayName.focus();
  }
}
