import { computeTargetTime, evaluateDriftCorrection } from '/js/syncMath.js';
import { HlsCinemaPlayer, unwrapStreamUrl } from '/js/player.js';
import { RoomSyncClient } from '/js/sync.js';

const STORAGE_NAME_KEY = 'rapchung_display_name';

const el = {
  toastContainer: document.getElementById('toastContainer'),
  lobbyView: document.getElementById('lobbyView'),
  roomView: document.getElementById('roomView'),
  lobbyConnectionStatus: document.getElementById('lobbyConnectionStatus'),

  // Lobby forms
  createRoomForm: document.getElementById('createRoomForm'),
  createDisplayName: document.getElementById('createDisplayName'),
  createRoomName: document.getElementById('createRoomName'),
  createStreamUrl: document.getElementById('createStreamUrl'),
  createStreamTitle: document.getElementById('createStreamTitle'),
  createPasscode: document.getElementById('createPasscode'),
  createUseProxy: document.getElementById('createUseProxy'),
  createHostOnly: document.getElementById('createHostOnly'),
  createIsPublic: document.getElementById('createIsPublic'),
  createRoomBtn: document.getElementById('createRoomBtn'),
  demoStreamList: document.getElementById('demoStreamList'),

  joinRoomForm: document.getElementById('joinRoomForm'),
  joinDisplayName: document.getElementById('joinDisplayName'),
  joinRoomCode: document.getElementById('joinRoomCode'),
  joinPasscode: document.getElementById('joinPasscode'),
  joinRoomPreview: document.getElementById('joinRoomPreview'),
  joinRoomBtn: document.getElementById('joinRoomBtn'),
  publicRoomsList: document.getElementById('publicRoomsList'),
  refreshPublicRoomsBtn: document.getElementById('refreshPublicRoomsBtn'),

  // Room view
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

  // Controls
  nowPlayingTitle: document.getElementById('nowPlayingTitle'),
  controlModeBadge: document.getElementById('controlModeBadge'),
  qualitySelect: document.getElementById('qualitySelect'),
  audioTrackWrap: document.getElementById('audioTrackWrap'),
  audioTrackSelect: document.getElementById('audioTrackSelect'),
  rateSelect: document.getElementById('rateSelect'),
  subtitleFileInput: document.getElementById('subtitleFileInput'),
  clearSubtitleBtn: document.getElementById('clearSubtitleBtn'),

  // Stream loader
  loadStreamForm: document.getElementById('loadStreamForm'),
  roomStreamTitleInput: document.getElementById('roomStreamTitleInput'),
  roomStreamUrlInput: document.getElementById('roomStreamUrlInput'),
  roomUseProxyCheckbox: document.getElementById('roomUseProxyCheckbox'),
  loadNowBtn: document.getElementById('loadNowBtn'),
  addToQueueBtn: document.getElementById('addToQueueBtn'),

  // Sidebar
  tabButtons: document.querySelectorAll('.tab-btn'),
  tabPanels: {
    chat: document.getElementById('tabChat'),
    queue: document.getElementById('tabQueue'),
    members: document.getElementById('tabMembers'),
  },
  queueCountBadge: document.getElementById('queueCountBadge'),
  memberCountBadge: document.getElementById('memberCountBadge'),
  chatMessages: document.getElementById('chatMessages'),
  chatForm: document.getElementById('chatForm'),
  chatInput: document.getElementById('chatInput'),
  autoNextCheckbox: document.getElementById('autoNextCheckbox'),
  queueList: document.getElementById('queueList'),
  roomDemoChips: document.getElementById('roomDemoChips'),
  membersList: document.getElementById('membersList'),
  hostSettingsBox: document.getElementById('hostSettingsBox'),
  settingHostOnly: document.getElementById('settingHostOnly'),
  settingIsPublic: document.getElementById('settingIsPublic'),
};

const state = {
  proxyEnabled: true,
  demoStreams: [],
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
  window.setTimeout(() => {
    node.remove();
  }, 3400);
}

function saveDisplayName(name) {
  const clean = name.trim();
  if (!clean) return;
  try {
    localStorage.setItem(STORAGE_NAME_KEY, clean);
  } catch {
    // Ignore storage quota / private mode failures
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

function isHost() {
  return Boolean(state.room && state.memberId && state.room.hostId === state.memberId);
}

function canControl() {
  if (!state.room) return false;
  if (!state.room.hostControlOnly) return true;
  return isHost();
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

// ================= PLAYER & SYNC INSTANCES =================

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

  onError({ message, suggestProxy }) {
    el.playerErrorText.textContent = message;
    el.playerErrorBanner.classList.remove('hidden');
    if (suggestProxy && state.proxyEnabled) {
      el.retryWithProxyBtn.classList.remove('hidden');
    } else {
      el.retryWithProxyBtn.classList.add('hidden');
    }
  },

  onErrorClear() {
    el.playerErrorBanner.classList.add('hidden');
  },
});

const syncClient = new RoomSyncClient({
  onConnectionChange(status) {
    if (status === 'connected') {
      el.lobbyConnectionStatus.textContent = 'Máy chủ sẵn sàng';
      el.lobbyConnectionStatus.className = 'status-pill status-ok';
      if (state.room) {
        setSyncPill('Đã kết nối lại — đang đồng bộ…', 'warn');
      }
    } else {
      el.lobbyConnectionStatus.textContent = 'Mất kết nối — đang thử lại…';
      el.lobbyConnectionStatus.className = 'status-pill status-err';
      if (state.room) {
        setSyncPill('Mất kết nối — đang nối lại…', 'err');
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
        state.room.currentQueueId = msg.currentQueueId ?? state.room.currentQueueId;
        renderNowPlaying();
        renderQueue();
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
        renderControlPermissions();
        break;

      case 'room_settings':
        if (!state.room) return;
        state.room.hostControlOnly = msg.hostControlOnly;
        state.room.isPublic = msg.isPublic;
        state.room.name = msg.name;
        el.roomTitleDisplay.textContent = state.room.name;
        renderControlPermissions();
        break;

      case 'queue_update':
        if (!state.room) return;
        state.room.queue = msg.queue;
        state.room.currentQueueId = msg.currentQueueId;
        renderQueue();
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
        if (state.room && !canControl()) {
          // Snap back to room truth if guest tried a blocked control
          syncClient.send({ type: 'sync_request' });
        }
        break;

      default:
        break;
    }
  },
});

// ================= PLAYBACK SYNC ENGINE =================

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
    Boolean(playback.useProxy) !== Boolean(player.currentUseProxy);

  const serverNowMs = syncClient.getEstimatedServerNowMs();
  const targetTime = computeTargetTime(playback, serverNowMs);

  if (sourceChanged && allowSourceLoad) {
    suppressLocalEvents(1200);
    el.roomStreamUrlInput.value = playback.streamUrl;
    el.roomStreamTitleInput.value = playback.streamTitle || '';
    el.roomUseProxyCheckbox.checked = Boolean(playback.useProxy);
    player.load(playback.streamUrl, {
      useProxy: playback.useProxy,
      startPosition: targetTime,
    });
    return;
  }

  const video = el.videoPlayer;
  const baseRate = playback.playbackRate || 1;
  el.rateSelect.value = String(baseRate);

  const decision = evaluateDriftCorrection({
    localTime: Number.isFinite(video.currentTime) ? video.currentTime : 0,
    targetTime,
    baseRate,
    isPlaying: playback.isPlaying,
    forceSeek,
  });

  if (decision.action === 'seek') {
    suppressLocalEvents(750);
    if (video.readyState >= 1) {
      const safeSeek = Number.isFinite(video.duration)
        ? Math.min(decision.targetTime, Math.max(0, video.duration - 0.1))
        : decision.targetTime;
      video.currentTime = Math.max(0, safeSeek);
    }
    video.playbackRate = baseRate;
  } else if (decision.action === 'rate') {
    video.playbackRate = decision.adjustedRate;
    setSyncPill(`Đang bắt kịp (${decision.driftSec > 0 ? '+' : ''}${decision.driftSec.toFixed(1)}s)`, 'warn');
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
      suppressLocalEvents(700);
      try {
        await video.play();
        el.autoplayOverlay.classList.add('hidden');
      } catch {
        // Browser blocked unmuted autoplay — prompt user with 1-click unlock
        el.autoplayOverlay.classList.remove('hidden');
      }
    }
  } else {
    el.autoplayOverlay.classList.add('hidden');
    if (!video.paused) {
      suppressLocalEvents(700);
      video.pause();
    }
  }
}

function startDriftWatchdog() {
  stopDriftWatchdog();
  state.driftTimer = window.setInterval(() => {
    if (!state.room || !state.room.playback?.streamUrl) return;
    if (!el.videoPlayer || el.videoPlayer.readyState < 2) return;
    if (el.videoPlayer.seeking) return;

    applyAuthoritativePlayback(state.room.playback, {
      forceSeek: false,
      allowSourceLoad: false,
    });
  }, 1500);
}

function stopDriftWatchdog() {
  if (state.driftTimer) {
    window.clearInterval(state.driftTimer);
    state.driftTimer = null;
  }
}

// ================= ROOM STATE & RENDERERS =================

function enterRoomState(memberId, room) {
  state.memberId = memberId;
  state.room = room;

  el.lobbyView.classList.add('hidden');
  el.roomView.classList.remove('hidden');
  updateBrowserUrl(room.code);

  el.roomTitleDisplay.textContent = room.name;
  el.roomCodeDisplay.textContent = room.code;
  el.roomStreamUrlInput.value = room.playback.streamUrl || '';
  el.roomStreamTitleInput.value = room.playback.streamTitle || '';
  el.roomUseProxyCheckbox.checked = Boolean(room.playback.useProxy);

  renderNowPlaying();
  renderMembers();
  renderControlPermissions();
  renderQueue();
  renderChatHistory();
  renderRoomDemoChips();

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
  loadBootstrapData();
}

function renderNowPlaying() {
  if (!state.room) return;
  const { streamUrl, streamTitle, useProxy } = state.room.playback;
  if (!streamUrl) {
    el.nowPlayingTitle.textContent = 'Chưa chọn nguồn';
  } else {
    el.nowPlayingTitle.textContent = `${streamTitle || 'Nguồn phát hiện tại'}${useProxy ? ' · Proxy' : ''}`;
  }
}

function renderControlPermissions() {
  if (!state.room) return;
  const host = isHost();
  const allowed = canControl();

  el.controlModeBadge.classList.toggle('hidden', !state.room.hostControlOnly);
  el.hostSettingsBox.classList.toggle('hidden', !host);
  el.settingHostOnly.checked = Boolean(state.room.hostControlOnly);
  el.settingIsPublic.checked = Boolean(state.room.isPublic);

  el.rateSelect.disabled = !allowed;
  el.loadNowBtn.disabled = !allowed;
  el.addToQueueBtn.disabled = !allowed;
  el.roomStreamUrlInput.disabled = !allowed;
  el.roomStreamTitleInput.disabled = !allowed;
  el.roomUseProxyCheckbox.disabled = !allowed || !state.proxyEnabled;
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

function renderQueue() {
  if (!state.room) return;
  const queue = state.room.queue || [];
  el.queueCountBadge.textContent = String(queue.length);
  el.queueList.innerHTML = '';

  if (queue.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'muted-empty';
    empty.textContent = 'Danh sách phát đang trống. Thêm link .m3u8 bên dưới video để chiếu nối tiếp.';
    el.queueList.appendChild(empty);
    return;
  }

  const allowed = canControl();
  queue.forEach((item, idx) => {
    const row = document.createElement('div');
    row.className = `queue-item${item.id === state.room.currentQueueId ? ' current' : ''}`;

    const mainBtn = document.createElement('button');
    mainBtn.type = 'button';
    mainBtn.className = 'queue-item-main';
    mainBtn.disabled = !allowed;
    mainBtn.addEventListener('click', () => {
      syncClient.send({ type: 'queue_select', itemId: item.id, autoPlay: true });
    });

    const title = document.createElement('span');
    title.className = 'queue-item-title';
    title.textContent = `${idx + 1}. ${item.title}`;

    const sub = document.createElement('span');
    sub.className = 'queue-item-sub';
    sub.textContent = `${item.useProxy ? '[Proxy] ' : ''}${item.url}`;

    mainBtn.appendChild(title);
    mainBtn.appendChild(sub);
    row.appendChild(mainBtn);

    if (allowed) {
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'icon-btn';
      delBtn.title = 'Xóa khỏi danh sách';
      delBtn.textContent = '✕';
      delBtn.addEventListener('click', () => {
        syncClient.send({ type: 'queue_remove', itemId: item.id });
      });
      row.appendChild(delBtn);
    }

    el.queueList.appendChild(row);
  });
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

// ================= BOOTSTRAP & DEMO STREAMS =================

function renderLobbyDemoChips() {
  el.demoStreamList.innerHTML = '';
  for (const demo of state.demoStreams) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'demo-chip';
    chip.textContent = demo.title;
    chip.addEventListener('click', () => {
      el.createStreamUrl.value = demo.url;
      el.createStreamTitle.value = demo.title;
      el.createUseProxy.checked = Boolean(demo.useProxy);
    });
    el.demoStreamList.appendChild(chip);
  }
}

function renderRoomDemoChips() {
  el.roomDemoChips.innerHTML = '';
  for (const demo of state.demoStreams) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'demo-chip';
    chip.textContent = `+ ${demo.title}`;
    chip.addEventListener('click', () => {
      if (!canControl()) {
        showToast('Chỉ chủ phòng mới có thể thêm nguồn phát.', { error: true });
        return;
      }
      syncClient.send({
        type: 'queue_add',
        title: demo.title,
        url: demo.url,
        useProxy: Boolean(demo.useProxy),
      });
    });
    el.roomDemoChips.appendChild(chip);
  }
}

function renderPublicRooms(rooms) {
  el.publicRoomsList.innerHTML = '';
  if (!rooms || rooms.length === 0) {
    const p = document.createElement('p');
    p.className = 'muted-empty';
    p.textContent = 'Chưa có phòng công khai nào đang hoạt động.';
    el.publicRoomsList.appendChild(p);
    return;
  }

  for (const r of rooms) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'public-room-item';
    btn.addEventListener('click', () => {
      el.joinRoomCode.value = r.code;
      checkRoomMetadata(r.code);
      if (!el.joinDisplayName.value.trim()) {
        el.joinDisplayName.focus();
      } else {
        el.joinRoomBtn.focus();
      }
    });

    const left = document.createElement('div');
    const title = document.createElement('span');
    title.className = 'public-room-title';
    title.textContent = `${r.name}${r.hasPasscode ? ' 🔒' : ''}`;

    const meta = document.createElement('span');
    meta.className = 'public-room-meta';
    meta.textContent = `${r.streamTitle} · ${r.memberCount} người xem`;

    left.appendChild(title);
    left.appendChild(meta);

    const code = document.createElement('span');
    code.className = 'mono';
    code.textContent = r.code;

    btn.appendChild(left);
    btn.appendChild(code);
    el.publicRoomsList.appendChild(btn);
  }
}

async function loadBootstrapData() {
  try {
    const res = await fetch('/api/bootstrap');
    if (!res.ok) return;
    const data = await res.json();
    state.proxyEnabled = Boolean(data.proxyEnabled);
    state.demoStreams = data.demoStreams || [];
    el.createUseProxy.disabled = !state.proxyEnabled;
    renderLobbyDemoChips();
    renderPublicRooms(data.publicRooms || []);
  } catch {
    // Non-fatal
  }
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
    el.joinRoomPreview.textContent = `Phòng "${info.name}" · ${info.memberCount} người đang xem${info.hasPasscode ? ' · Cần mật khẩu' : ''}`;
    el.joinRoomPreview.classList.remove('hidden');
  } catch {
    el.joinRoomPreview.classList.add('hidden');
  }
}

// ================= EVENT LISTENERS =================

el.createRoomForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const displayName = el.createDisplayName.value.trim();
  if (!displayName) {
    showToast('Vui lòng nhập tên hiển thị.', { error: true });
    return;
  }
  saveDisplayName(displayName);
  el.createRoomBtn.disabled = true;

  try {
    const rawStreamUrl = el.createStreamUrl.value.trim();
    const cleanedStreamUrl = unwrapStreamUrl(rawStreamUrl);
    if (rawStreamUrl && cleanedStreamUrl && cleanedStreamUrl !== rawStreamUrl) {
      el.createStreamUrl.value = cleanedStreamUrl;
      showToast('Đã tự tách link .m3u8 trực tiếp từ link player nhúng.');
    }

    const res = await fetch('/api/rooms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: el.createRoomName.value.trim(),
        streamUrl: cleanedStreamUrl,
        streamTitle: el.createStreamTitle.value.trim(),
        useProxy: el.createUseProxy.checked,
        hostControlOnly: el.createHostOnly.checked,
        isPublic: el.createIsPublic.checked,
        passcode: el.createPasscode.value.trim(),
      }),
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.error || 'Không thể tạo phòng.');
    }
    syncClient.joinRoom(data.code, displayName, el.createPasscode.value.trim());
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
    showToast('Vui lòng nhập tên hiển thị và mã phòng hợp lệ.', { error: true });
    return;
  }
  saveDisplayName(displayName);
  syncClient.joinRoom(code, displayName, el.joinPasscode.value.trim());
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

el.refreshPublicRoomsBtn.addEventListener('click', loadBootstrapData);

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
  setSyncPill('Đang đồng bộ lại…', 'warn');
  syncClient.send({ type: 'sync_request' });
});

el.theaterModeBtn.addEventListener('click', () => {
  const isTheater = el.roomWorkspace.classList.toggle('theater-mode');
  el.theaterModeBtn.textContent = isTheater ? 'Thu gọn' : 'Rạp rộng';
});

el.unlockAutoplayBtn.addEventListener('click', async () => {
  el.autoplayOverlay.classList.add('hidden');
  if (state.room?.playback) {
    await applyAuthoritativePlayback(state.room.playback, {
      forceSeek: true,
      allowSourceLoad: false,
    });
  }
});

el.retryWithProxyBtn.addEventListener('click', () => {
  if (!state.room?.playback?.streamUrl) return;
  if (canControl()) {
    syncClient.send({ type: 'playback_action', action: 'toggle_proxy', useProxy: true });
    showToast('Đã bật Proxy CORS cho cả phòng.');
  } else {
    // Local fallback reload via proxy if guest lacks room control
    player.load(state.room.playback.streamUrl, {
      useProxy: true,
      startPosition: computeTargetTime(state.room.playback, syncClient.getEstimatedServerNowMs()),
    });
    showToast('Đang tải lại nguồn riêng của bạn qua Proxy CORS.');
  }
});

// Local video element events -> broadcast to room
el.videoPlayer.addEventListener('play', () => {
  if (!state.room || isSuppressingLocalEvents()) return;
  if (!canControl()) {
    showToast('Chỉ chủ phòng mới được phát/tạm dừng.', { error: true });
    applyAuthoritativePlayback(state.room.playback, { forceSeek: true, allowSourceLoad: false });
    return;
  }
  syncClient.send({
    type: 'playback_action',
    action: 'play',
    anchorTime: el.videoPlayer.currentTime,
  });
});

el.videoPlayer.addEventListener('pause', () => {
  if (!state.room || isSuppressingLocalEvents() || el.videoPlayer.seeking) return;
  if (!canControl()) {
    applyAuthoritativePlayback(state.room.playback, { forceSeek: false, allowSourceLoad: false });
    return;
  }
  syncClient.send({
    type: 'playback_action',
    action: 'pause',
    anchorTime: el.videoPlayer.currentTime,
  });
});

el.videoPlayer.addEventListener('seeked', () => {
  if (!state.room || isSuppressingLocalEvents()) return;
  const now = Date.now();
  if (now - state.lastSeekBroadcastAt < 250) return;
  state.lastSeekBroadcastAt = now;

  if (!canControl()) {
    showToast('Chỉ chủ phòng mới được tua phim.', { error: true });
    applyAuthoritativePlayback(state.room.playback, { forceSeek: true, allowSourceLoad: false });
    return;
  }
  syncClient.send({
    type: 'playback_action',
    action: 'seek',
    anchorTime: el.videoPlayer.currentTime,
    isPlaying: !el.videoPlayer.paused,
  });
});

el.videoPlayer.addEventListener('ended', () => {
  if (!state.room || !el.autoNextCheckbox.checked || !canControl()) return;
  const queue = state.room.queue || [];
  if (!state.room.currentQueueId || queue.length < 2) return;
  const idx = queue.findIndex((item) => item.id === state.room.currentQueueId);
  if (idx >= 0 && idx + 1 < queue.length) {
    syncClient.send({ type: 'queue_select', itemId: queue[idx + 1].id, autoPlay: true });
  }
});

// Controls strip events
el.qualitySelect.addEventListener('change', () => {
  player.setQualityLevel(Number(el.qualitySelect.value));
});

el.audioTrackSelect.addEventListener('change', () => {
  player.setAudioTrack(Number(el.audioTrackSelect.value));
});

el.rateSelect.addEventListener('change', () => {
  if (!state.room || !canControl()) return;
  syncClient.send({
    type: 'playback_action',
    action: 'rate',
    playbackRate: Number(el.rateSelect.value),
  });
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

// Load stream & Add to queue
el.loadStreamForm.addEventListener('submit', (event) => {
  event.preventDefault();
  if (!state.room || !canControl()) return;
  const rawUrl = el.roomStreamUrlInput.value.trim();
  if (!rawUrl) return;
  const url = unwrapStreamUrl(rawUrl);
  if (url && url !== rawUrl) {
    el.roomStreamUrlInput.value = url;
    showToast('Đã tự tách link .m3u8 trực tiếp từ link player nhúng.');
  }
  syncClient.send({
    type: 'playback_action',
    action: 'load_stream',
    streamUrl: url,
    streamTitle: el.roomStreamTitleInput.value.trim() || 'Nguồn phát hiện tại',
    useProxy: el.roomUseProxyCheckbox.checked,
    autoPlay: true,
  });
});

el.addToQueueBtn.addEventListener('click', () => {
  if (!state.room || !canControl()) return;
  const rawUrl = el.roomStreamUrlInput.value.trim();
  if (!rawUrl) {
    showToast('Vui lòng dán link .m3u8 trước khi thêm vào danh sách.', { error: true });
    return;
  }
  const url = unwrapStreamUrl(rawUrl);
  if (url && url !== rawUrl) {
    showToast('Đã tự tách link .m3u8 trực tiếp từ link player nhúng.');
  }
  syncClient.send({
    type: 'queue_add',
    title: el.roomStreamTitleInput.value.trim(),
    url,
    useProxy: el.roomUseProxyCheckbox.checked,
  });
  el.roomStreamTitleInput.value = '';
  el.roomStreamUrlInput.value = '';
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

// Host settings
el.settingHostOnly.addEventListener('change', () => {
  if (!isHost()) return;
  syncClient.send({ type: 'update_settings', hostControlOnly: el.settingHostOnly.checked });
});

el.settingIsPublic.addEventListener('change', () => {
  if (!isHost()) return;
  syncClient.send({ type: 'update_settings', isPublic: el.settingIsPublic.checked });
});

// Keyboard shortcuts inside watch room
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
      if (!canControl()) return;
      if (video.paused) {
        video.play().catch(() => {});
      } else {
        video.pause();
      }
      break;
    case 'arrowright':
      event.preventDefault();
      if (!canControl() || !Number.isFinite(video.currentTime)) return;
      video.currentTime = Math.min(video.duration || Infinity, video.currentTime + 5);
      break;
    case 'arrowleft':
      event.preventDefault();
      if (!canControl() || !Number.isFinite(video.currentTime)) return;
      video.currentTime = Math.max(0, video.currentTime - 5);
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
loadBootstrapData();
syncClient.connect();

const initialRoomCode = extractRoomCodeFromLocation();
if (initialRoomCode) {
  el.joinRoomCode.value = initialRoomCode;
  checkRoomMetadata(initialRoomCode);
  if (el.joinDisplayName.value.trim()) {
    el.joinRoomBtn.focus();
  } else {
    el.joinDisplayName.focus();
  }
}
