import { computeTargetTime, evaluateDriftCorrection } from '/js/syncMath.js?v=8';
import { HlsCinemaPlayer, unwrapStreamUrl } from '/js/player.js?v=8';
import { RoomSyncClient } from '/js/sync.js?v=8';

const STORAGE_NAME_KEY = 'rapchung_display_name';

const el = {
  toastContainer: document.getElementById('toastContainer'),
  lobbyView: document.getElementById('lobbyView'),
  roomView: document.getElementById('roomView'),
  lobbyConnectionStatus: document.getElementById('lobbyConnectionStatus'),

  // Lobby entry
  modeButtons: document.querySelectorAll('.mode-btn'),
  createRoomForm: document.getElementById('createRoomForm'),
  createRoomName: document.getElementById('createRoomName'),
  createDisplayName: document.getElementById('createDisplayName'),
  createMovieSearch: document.getElementById('createMovieSearch'),
  createDirectUrlBtn: document.getElementById('createDirectUrlBtn'),
  createSelectedMovie: document.getElementById('createSelectedMovie'),
  createSelectedPoster: document.getElementById('createSelectedPoster'),
  createSelectedTitle: document.getElementById('createSelectedTitle'),
  createSelectedSub: document.getElementById('createSelectedSub'),
  createEpisodePickers: document.getElementById('createEpisodePickers'),
  createServerSelect: document.getElementById('createServerSelect'),
  createEpisodeSelect: document.getElementById('createEpisodeSelect'),
  clearCreateMovieBtn: document.getElementById('clearCreateMovieBtn'),
  createRoomBtn: document.getElementById('createRoomBtn'),

  joinRoomForm: document.getElementById('joinRoomForm'),
  joinDisplayName: document.getElementById('joinDisplayName'),
  joinRoomCode: document.getElementById('joinRoomCode'),
  joinRoomPreview: document.getElementById('joinRoomPreview'),
  joinRoomBtn: document.getElementById('joinRoomBtn'),

  // Lobby visual poster catalog
  lobbyCatalogHeading: document.getElementById('lobbyCatalogHeading'),
  lobbyCatalogHint: document.getElementById('lobbyCatalogHint'),
  lobbyMovieGrid: document.getElementById('lobbyMovieGrid'),

  // Room topbar
  leaveRoomBtn: document.getElementById('leaveRoomBtn'),
  roomTitleDisplay: document.getElementById('roomTitleDisplay'),
  roomCodeDisplay: document.getElementById('roomCodeDisplay'),
  copyInviteBtn: document.getElementById('copyInviteBtn'),
  syncStatusPill: document.getElementById('syncStatusPill'),
  theaterModeBtn: document.getElementById('theaterModeBtn'),
  roomWorkspace: document.getElementById('roomWorkspace'),

  // Player
  videoPlayer: document.getElementById('videoPlayer'),
  reactionOverlay: document.getElementById('reactionOverlay'),
  emptyStreamOverlay: document.getElementById('emptyStreamOverlay'),
  emptyOpenCatalogBtn: document.getElementById('emptyOpenCatalogBtn'),
  autoplayOverlay: document.getElementById('autoplayOverlay'),
  unlockAutoplayBtn: document.getElementById('unlockAutoplayBtn'),
  playerErrorBanner: document.getElementById('playerErrorBanner'),
  playerErrorText: document.getElementById('playerErrorText'),
  retryWithProxyBtn: document.getElementById('retryWithProxyBtn'),

  // Watch bar
  nowPlayingLabel: document.getElementById('nowPlayingLabel'),
  quickEpNav: document.getElementById('quickEpNav'),
  prevEpBtn: document.getElementById('prevEpBtn'),
  nextEpBtn: document.getElementById('nextEpBtn'),
  openCatalogBtn: document.getElementById('openCatalogBtn'),
  resyncBtn: document.getElementById('resyncBtn'),
  togglePlayerSettingsBtn: document.getElementById('togglePlayerSettingsBtn'),
  playerSettingsDrawer: document.getElementById('playerSettingsDrawer'),
  qualitySelect: document.getElementById('qualitySelect'),
  audioTrackWrap: document.getElementById('audioTrackWrap'),
  audioTrackSelect: document.getElementById('audioTrackSelect'),
  rateSelect: document.getElementById('rateSelect'),
  subtitleFileInput: document.getElementById('subtitleFileInput'),
  clearSubtitleBtn: document.getElementById('clearSubtitleBtn'),

  // Sidebar tabs
  tabButtons: document.querySelectorAll('.tab-btn'),
  tabPanels: {
    chat: document.getElementById('tabChat'),
    episodes: document.getElementById('tabEpisodes'),
    members: document.getElementById('tabMembers'),
  },
  episodeCountBadge: document.getElementById('episodeCountBadge'),
  memberCountBadge: document.getElementById('memberCountBadge'),
  chatMessages: document.getElementById('chatMessages'),
  chatForm: document.getElementById('chatForm'),
  chatInput: document.getElementById('chatInput'),
  episodeEmptyState: document.getElementById('episodeEmptyState'),
  episodesOpenCatalogBtn: document.getElementById('episodesOpenCatalogBtn'),
  episodeTabContent: document.getElementById('episodeTabContent'),
  roomServerTabs: document.getElementById('roomServerTabs'),
  roomEpisodeGrid: document.getElementById('roomEpisodeGrid'),
  membersList: document.getElementById('membersList'),
  sidebarRoomCode: document.getElementById('sidebarRoomCode'),
  sidebarCopyInviteBtn: document.getElementById('sidebarCopyInviteBtn'),

  // Room Movie Browser Modal
  catalogModal: document.getElementById('catalogModal'),
  closeCatalogModalBtn: document.getElementById('closeCatalogModalBtn'),
  modalMovieSearch: document.getElementById('modalMovieSearch'),
  modalDirectUrlBtn: document.getElementById('modalDirectUrlBtn'),
  modalCatalogHeading: document.getElementById('modalCatalogHeading'),
  modalMovieGrid: document.getElementById('modalMovieGrid'),
};

const state = {
  proxyEnabled: true,
  room: null,
  memberId: null,
  suppressLocalEventsUntil: 0,
  lastSeekBroadcastAt: 0,
  wasBuffering: false,
  driftTimer: null,
  keepAliveTimer: null,
  wakeLockSentinel: null,
  rttMs: null,

  latestMovies: [],
  latestLoaded: false,
  createSelection: null,
  roomMovieDetail: null,
  roomSelectedServerIdx: 0,
  loadedRoomMovieSlug: '',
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
    // Ignore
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

function suppressLocalEvents(ms = 420) {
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

function isDirectUrlInput(text) {
  return /^https?:\/\/\S+/i.test(String(text || '').trim());
}

// ================= KKPHIM CATALOG API =================

async function fetchLatestMovies() {
  if (state.latestLoaded && state.latestMovies.length > 0) {
    return state.latestMovies;
  }
  const res = await fetch('/api/movies/latest?page=1');
  if (!res.ok) throw new Error('Không tải được danh sách phim mới.');
  const data = await res.json();
  state.latestMovies = Array.isArray(data.items) ? data.items : [];
  state.latestLoaded = true;
  return state.latestMovies;
}

async function searchMoviesApi(keyword) {
  const res = await fetch(`/api/movies/search?q=${encodeURIComponent(keyword)}&limit=18`);
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || 'Không thể tìm phim lúc này.');
  }
  const data = await res.json();
  return Array.isArray(data.items) ? data.items : [];
}

async function fetchMovieDetailApi(slug) {
  const res = await fetch(`/api/movies/${encodeURIComponent(slug)}`);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || 'Không tải được danh sách tập phim.');
  }
  return data;
}

function renderPosterGrid(gridEl, items, { selectedSlug = '', emptyMessage = 'Không tìm thấy phim phù hợp.', onPick }) {
  gridEl.innerHTML = '';

  if (!items || items.length === 0) {
    const p = document.createElement('p');
    p.className = 'catalog-state';
    p.textContent = emptyMessage;
    gridEl.appendChild(p);
    return;
  }

  for (const movie of items) {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = `poster-card${selectedSlug && movie.slug === selectedSlug ? ' selected' : ''}`;
    card.addEventListener('click', () => onPick(movie));

    const media = document.createElement('div');
    media.className = 'poster-media';

    const img = document.createElement('img');
    img.loading = 'lazy';
    img.alt = movie.name;
    img.src = movie.poster || movie.thumb || '';
    img.onerror = () => {
      img.style.visibility = 'hidden';
    };
    media.appendChild(img);

    const badgeText = [movie.episodeCurrent, movie.quality].filter(Boolean).join(' · ');
    if (badgeText) {
      const badge = document.createElement('span');
      badge.className = 'poster-badge';
      badge.textContent = badgeText;
      media.appendChild(badge);
    }

    const info = document.createElement('div');
    info.className = 'poster-info';

    const title = document.createElement('span');
    title.className = 'poster-title';
    title.textContent = movie.name;

    const subParts = [];
    if (movie.year) subParts.push(String(movie.year));
    if (movie.lang) subParts.push(movie.lang);
    else if (movie.originName && movie.originName !== movie.name) subParts.push(movie.originName);

    const sub = document.createElement('span');
    sub.className = 'poster-sub';
    sub.textContent = subParts.join(' · ') || 'KKPhim';

    info.appendChild(title);
    info.appendChild(sub);
    card.appendChild(media);
    card.appendChild(info);
    gridEl.appendChild(card);
  }
}

// ================= LOBBY CATALOG & SELECTION =================

let lobbySearchSeq = 0;
let lobbySearchTimer = null;

async function refreshLobbyCatalog(rawQuery = '') {
  const q = rawQuery.trim();
  const isUrl = isDirectUrlInput(q);
  el.createDirectUrlBtn.classList.toggle('hidden', !isUrl);
  if (isUrl) return;

  const seq = ++lobbySearchSeq;
  if (!q) {
    el.lobbyCatalogHeading.textContent = 'Phim mới cập nhật';
    el.lobbyCatalogHint.textContent = 'Chạm vào phim để chọn';
    try {
      const latest = await fetchLatestMovies();
      if (seq !== lobbySearchSeq) return;
      renderPosterGrid(el.lobbyMovieGrid, latest, {
        selectedSlug: state.createSelection?.movieSlug || '',
        emptyMessage: 'Chưa tải được phim mới. Gõ tên phim vào ô tìm kiếm để thử lại.',
        onPick: selectLobbyMovie,
      });
    } catch (err) {
      if (seq !== lobbySearchSeq) return;
      renderPosterGrid(el.lobbyMovieGrid, [], {
        emptyMessage: err?.message || 'Không tải được kho phim.',
        onPick: selectLobbyMovie,
      });
    }
    return;
  }

  el.lobbyCatalogHeading.textContent = `Kết quả cho "${q}"`;
  el.lobbyCatalogHint.textContent = 'Đang tìm…';
  try {
    const items = await searchMoviesApi(q);
    if (seq !== lobbySearchSeq) return;
    el.lobbyCatalogHint.textContent = `${items.length} kết quả`;
    renderPosterGrid(el.lobbyMovieGrid, items, {
      selectedSlug: state.createSelection?.movieSlug || '',
      emptyMessage: `Không tìm thấy phim nào khớp "${q}".`,
      onPick: selectLobbyMovie,
    });
  } catch (err) {
    if (seq !== lobbySearchSeq) return;
    el.lobbyCatalogHint.textContent = 'Lỗi kết nối';
    renderPosterGrid(el.lobbyMovieGrid, [], {
      emptyMessage: err?.message || 'Lỗi tìm phim.',
      onPick: selectLobbyMovie,
    });
  }
}

function updateCreateSelectedEpisode() {
  const sel = state.createSelection;
  if (!sel || sel.type !== 'catalog') return;
  const server = sel.servers[sel.serverIdx] || sel.servers[0];
  if (!server) return;
  const ep = server.episodes[sel.epIdx] || server.episodes[0];
  if (!ep) return;

  sel.streamUrl = ep.m3u8;
  sel.serverName = server.serverName;
  sel.episodeName = ep.name;
  sel.streamTitle = `${sel.movie.name} — ${ep.name}`;
  el.createSelectedSub.textContent = `${server.serverName} · ${ep.name}`;
}

function populateCreateEpisodePickers() {
  const sel = state.createSelection;
  if (!sel || sel.type !== 'catalog') return;

  el.createServerSelect.innerHTML = '';
  sel.servers.forEach((srv, idx) => {
    const opt = document.createElement('option');
    opt.value = String(idx);
    opt.textContent = srv.serverName;
    el.createServerSelect.appendChild(opt);
  });
  el.createServerSelect.value = String(sel.serverIdx);

  const server = sel.servers[sel.serverIdx] || sel.servers[0];
  el.createEpisodeSelect.innerHTML = '';
  (server?.episodes || []).forEach((ep, idx) => {
    const opt = document.createElement('option');
    opt.value = String(idx);
    opt.textContent = ep.name;
    el.createEpisodeSelect.appendChild(opt);
  });
  el.createEpisodeSelect.value = String(sel.epIdx);

  const needsPickers = sel.servers.length > 1 || (server?.episodes?.length || 0) > 1;
  el.createEpisodePickers.classList.toggle('hidden', !needsPickers);
  updateCreateSelectedEpisode();
}

function clearCreateMovieSelection() {
  state.createSelection = null;
  el.createSelectedMovie.classList.add('hidden');
  el.lobbyMovieGrid.querySelectorAll('.poster-card.selected').forEach((c) => c.classList.remove('selected'));
}

async function selectLobbyMovie(movieCard) {
  setLobbyMode('create');
  showToast(`Đang tải "${movieCard.name}"…`);
  try {
    const detail = await fetchMovieDetailApi(movieCard.slug);
    if (!detail.servers || detail.servers.length === 0) {
      throw new Error('Phim này chưa có nguồn phát .m3u8.');
    }
    state.createSelection = {
      type: 'catalog',
      movie: detail.movie,
      servers: detail.servers,
      serverIdx: 0,
      epIdx: 0,
      movieSlug: detail.movie.slug,
      streamUrl: '',
      streamTitle: '',
      serverName: '',
      episodeName: '',
    };
    el.createSelectedPoster.src = detail.movie.poster || detail.movie.thumb || '';
    el.createSelectedPoster.classList.toggle('hidden', !el.createSelectedPoster.src);
    el.createSelectedTitle.textContent = detail.movie.name;
    populateCreateEpisodePickers();
    el.createSelectedMovie.classList.remove('hidden');

    if (!el.createRoomName.value.trim()) {
      el.createRoomName.value = detail.movie.name;
    }

    el.createRoomForm.scrollIntoView({ behavior: 'smooth', block: 'center' });
  } catch (err) {
    showToast(err?.message || 'Không thể tải phim này.', { error: true });
  }
}

function selectLobbyDirectUrl(directUrl) {
  state.createSelection = {
    type: 'direct',
    movieSlug: '',
    serverName: '',
    episodeName: '',
    streamUrl: directUrl,
    streamTitle: el.createRoomName.value.trim() || 'Nguồn phát trực tiếp',
  };
  el.createSelectedPoster.classList.add('hidden');
  el.createEpisodePickers.classList.add('hidden');
  el.createSelectedTitle.textContent = 'Link .m3u8 trực tiếp';
  el.createSelectedSub.textContent = directUrl;
  el.createSelectedMovie.classList.remove('hidden');
  el.createDirectUrlBtn.classList.add('hidden');
}

// ================= ROOM MOVIE MODAL =================

let modalSearchSeq = 0;
let modalSearchTimer = null;

function openCatalogModal() {
  el.catalogModal.classList.remove('hidden');
  el.modalMovieSearch.value = '';
  el.modalDirectUrlBtn.classList.add('hidden');
  refreshModalCatalog('');
  window.setTimeout(() => el.modalMovieSearch.focus(), 60);
}

function closeCatalogModal() {
  el.catalogModal.classList.add('hidden');
}

async function refreshModalCatalog(rawQuery = '') {
  const q = rawQuery.trim();
  const isUrl = isDirectUrlInput(q);
  el.modalDirectUrlBtn.classList.toggle('hidden', !isUrl);
  if (isUrl) return;

  const seq = ++modalSearchSeq;
  if (!q) {
    el.modalCatalogHeading.textContent = 'Phim mới cập nhật';
    try {
      const latest = await fetchLatestMovies();
      if (seq !== modalSearchSeq) return;
      renderPosterGrid(el.modalMovieGrid, latest, {
        selectedSlug: state.loadedRoomMovieSlug,
        emptyMessage: 'Không tải được danh sách phim mới.',
        onPick: pickRoomMovie,
      });
    } catch (err) {
      if (seq !== modalSearchSeq) return;
      renderPosterGrid(el.modalMovieGrid, [], {
        emptyMessage: err?.message || 'Lỗi tải kho phim.',
        onPick: pickRoomMovie,
      });
    }
    return;
  }

  el.modalCatalogHeading.textContent = `Đang tìm "${q}"…`;
  try {
    const items = await searchMoviesApi(q);
    if (seq !== modalSearchSeq) return;
    el.modalCatalogHeading.textContent = `Kết quả cho "${q}" (${items.length})`;
    renderPosterGrid(el.modalMovieGrid, items, {
      selectedSlug: state.loadedRoomMovieSlug,
      emptyMessage: `Không tìm thấy phim nào cho "${q}".`,
      onPick: pickRoomMovie,
    });
  } catch (err) {
    if (seq !== modalSearchSeq) return;
    el.modalCatalogHeading.textContent = 'Lỗi tìm kiếm';
    renderPosterGrid(el.modalMovieGrid, [], {
      emptyMessage: err?.message || 'Lỗi tìm phim.',
      onPick: pickRoomMovie,
    });
  }
}

async function pickRoomMovie(movieCard) {
  if (!state.room) return;
  closeCatalogModal();
  showToast(`Đang nạp "${movieCard.name}"…`);
  try {
    const detail = await fetchMovieDetailApi(movieCard.slug);
    const firstServer = detail.servers?.[0];
    const firstEp = firstServer?.episodes?.[0];
    if (!firstEp) {
      throw new Error('Phim này chưa có nguồn phát .m3u8.');
    }
    state.roomMovieDetail = detail;
    state.loadedRoomMovieSlug = detail.movie.slug;
    state.roomSelectedServerIdx = 0;

    syncClient.send({
      type: 'playback_action',
      action: 'load_stream',
      streamUrl: firstEp.m3u8,
      streamTitle: `${detail.movie.name} — ${firstEp.name}`,
      movieSlug: detail.movie.slug,
      serverName: firstServer.serverName,
      episodeName: firstEp.name,
      useProxy: false,
      autoPlay: true,
    });
  } catch (err) {
    showToast(err?.message || 'Không thể tải phim này.', { error: true });
  }
}

function pickRoomDirectUrl(directUrl) {
  if (!state.room) return;
  closeCatalogModal();
  syncClient.send({
    type: 'playback_action',
    action: 'load_stream',
    streamUrl: directUrl,
    streamTitle: state.room.name,
    movieSlug: '',
    serverName: '',
    episodeName: '',
    useProxy: false,
    autoPlay: true,
  });
}

// ================= ROOM EPISODES & QUICK PREV/NEXT =================

function getCurrentServerAndEpisodeIndex() {
  const detail = state.roomMovieDetail;
  if (!detail || !detail.servers?.length) return { server: null, epIdx: -1 };
  const server = detail.servers[state.roomSelectedServerIdx] || detail.servers[0];
  const currentUrl = state.room?.playback?.streamUrl || '';
  const currentEpName = state.room?.playback?.episodeName || '';
  const epIdx = server.episodes.findIndex(
    (ep) =>
      ep.m3u8 === currentUrl ||
      (ep.name === currentEpName && server.serverName === state.room?.playback?.serverName)
  );
  return { server, epIdx };
}

function playEpisodeByIndex(server, epIdx) {
  if (!state.room || !state.roomMovieDetail || !server) return;
  const ep = server.episodes[epIdx];
  if (!ep) return;
  syncClient.send({
    type: 'playback_action',
    action: 'load_stream',
    streamUrl: ep.m3u8,
    streamTitle: `${state.roomMovieDetail.movie.name} — ${ep.name}`,
    movieSlug: state.roomMovieDetail.movie.slug,
    serverName: server.serverName,
    episodeName: ep.name,
    useProxy: false,
    autoPlay: true,
  });
}

async function syncRoomMovieCatalog(movieSlug, activeServerName = '', activeEpisodeName = '') {
  if (!movieSlug) {
    state.roomMovieDetail = null;
    state.loadedRoomMovieSlug = '';
    renderRoomEpisodePanel();
    return;
  }

  if (state.loadedRoomMovieSlug !== movieSlug) {
    try {
      const detail = await fetchMovieDetailApi(movieSlug);
      state.roomMovieDetail = detail;
      state.loadedRoomMovieSlug = movieSlug;
      state.roomSelectedServerIdx = 0;
    } catch {
      renderRoomEpisodePanel();
      return;
    }
  }

  if (activeServerName && state.roomMovieDetail?.servers) {
    const idx = state.roomMovieDetail.servers.findIndex((s) => s.serverName === activeServerName);
    if (idx >= 0) state.roomSelectedServerIdx = idx;
  }

  renderRoomEpisodePanel(activeEpisodeName);
}

function renderRoomEpisodePanel(activeEpisodeName = '') {
  const detail = state.roomMovieDetail;
  if (!detail || !detail.servers || detail.servers.length === 0) {
    el.episodeCountBadge.textContent = '0';
    el.episodeEmptyState.classList.remove('hidden');
    el.episodeTabContent.classList.add('hidden');
    el.quickEpNav.classList.add('hidden');
    return;
  }

  el.episodeEmptyState.classList.add('hidden');
  el.episodeTabContent.classList.remove('hidden');

  const server = detail.servers[state.roomSelectedServerIdx] || detail.servers[0];
  el.episodeCountBadge.textContent = String(server.episodes.length);

  // Quick prev / next buttons under video
  const { epIdx } = getCurrentServerAndEpisodeIndex();
  const hasMultipleEps = server.episodes.length > 1;
  el.quickEpNav.classList.toggle('hidden', !hasMultipleEps);
  el.prevEpBtn.disabled = epIdx <= 0;
  el.nextEpBtn.disabled = epIdx < 0 || epIdx >= server.episodes.length - 1;

  // Server tabs
  el.roomServerTabs.innerHTML = '';
  detail.servers.forEach((srv, idx) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `server-tab${idx === state.roomSelectedServerIdx ? ' active' : ''}`;
    btn.textContent = srv.serverName;
    btn.addEventListener('click', () => {
      state.roomSelectedServerIdx = idx;
      renderRoomEpisodePanel(activeEpisodeName);
    });
    el.roomServerTabs.appendChild(btn);
  });

  // Episode grid
  const currentEpName = activeEpisodeName || state.room?.playback?.episodeName || '';
  const currentUrl = state.room?.playback?.streamUrl || '';
  el.roomEpisodeGrid.innerHTML = '';
  server.episodes.forEach((ep, idx) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    const isActive =
      ep.m3u8 === currentUrl ||
      (ep.name === currentEpName && server.serverName === state.room?.playback?.serverName);
    btn.className = `episode-btn${isActive ? ' active' : ''}`;
    btn.textContent = ep.name;
    btn.addEventListener('click', () => playEpisodeByIndex(server, idx));
    el.roomEpisodeGrid.appendChild(btn);
  });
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
      const target = computeTargetTime(state.room.playback, syncClient.getEstimatedServerNowMs());
      applyAuthoritativePlayback(state.room.playback, {
        forceSeek: target > 1.5,
        allowSourceLoad: false,
      });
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
        setSyncPill('Đang nối lại…', 'warn');
      }
    } else {
      el.lobbyConnectionStatus.textContent = 'Đang nối lại…';
      el.lobbyConnectionStatus.className = 'status-pill status-err';
      if (state.room) {
        setSyncPill('Mất mạng…', 'err');
      }
    }
  },

  onClockSample({ rttMs }) {
    state.rttMs = rttMs;
    if (state.room && syncClient.connected) {
      setSyncPill(`${rttMs}ms`, 'ok');
    }
  },

  onMessage(msg) {
    switch (msg.type) {
      case 'room_state':
        enterRoomState(msg.memberId, msg.room);
        break;

      case 'playback_update': {
        if (!state.room) return;
        state.room.stateVersion = msg.stateVersion;
        state.room.playback = msg.playback;
        renderNowPlaying();
        syncRoomMovieCatalog(
          msg.playback.movieSlug,
          msg.playback.serverName,
          msg.playback.episodeName
        );
        // Never echo-seek back onto the member who just triggered play/pause/seek/rate locally
        const isOwnEcho =
          Boolean(msg.actorId && msg.actorId === state.memberId) &&
          msg.reason !== 'load_stream' &&
          msg.reason !== 'resync' &&
          msg.reason !== 'toggle_proxy';
        if (isOwnEcho) {
          return;
        }
        applyAuthoritativePlayback(msg.playback, {
          forceSeek: msg.reason === 'seek' || msg.reason === 'load_stream' || msg.reason === 'resync',
          allowSourceLoad: true,
        });
        break;
      }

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

function clearPendingRemoteSeek() {
  state.pendingRemoteSeek = false;
  if (state.pendingRemoteSeekTimer) {
    window.clearTimeout(state.pendingRemoteSeekTimer);
    state.pendingRemoteSeekTimer = null;
  }
}

function performProgrammaticSeek(video, targetSec) {
  if (!video || video.readyState < 1) return false;
  const safeSeek = Number.isFinite(video.duration)
    ? Math.min(Math.max(0, targetSec), Math.max(0, video.duration - 0.1))
    : Math.max(0, targetSec);

  if (Math.abs((video.currentTime || 0) - safeSeek) < 0.35) {
    return false;
  }

  clearPendingRemoteSeek();
  state.pendingRemoteSeek = true;
  state.lastRemoteSeekAt = Date.now();
  state.pendingRemoteSeekTimer = window.setTimeout(() => {
    state.pendingRemoteSeek = false;
    state.pendingRemoteSeekTimer = null;
  }, 6000);

  suppressLocalEvents(1000);
  video.currentTime = safeSeek;
  return true;
}

async function applyAuthoritativePlayback(
  playback,
  { forceSeek = false, allowSourceLoad = true, fromWatchdog = false } = {}
) {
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
    clearPendingRemoteSeek();
    state.lastRemoteSeekAt = Date.now();
    suppressLocalEvents(1500);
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

  // When watching solo, don't fight the local HLS decoder with automatic drift corrections
  const memberCount = state.room?.members?.length || 1;
  if (fromWatchdog && memberCount <= 1) {
    if (Math.abs(video.playbackRate - baseRate) >= 0.015) {
      video.playbackRate = baseRate;
    }
    if (syncClient.connected) {
      setSyncPill(state.rttMs !== null ? `${state.rttMs}ms` : 'Đồng bộ', 'ok');
    }
    return;
  }

  const decision = evaluateDriftCorrection({
    localTime: Number.isFinite(video.currentTime) ? video.currentTime : 0,
    targetTime,
    baseRate,
    isPlaying: playback.isPlaying,
    forceSeek,
  });

  const seekCooldownActive = Date.now() - (state.lastRemoteSeekAt || 0) < 5000;

  if (decision.action === 'seek') {
    if (forceSeek || (!seekCooldownActive && !state.pendingRemoteSeek)) {
      performProgrammaticSeek(video, decision.targetTime);
    }
    if (Math.abs(video.playbackRate - baseRate) >= 0.015) {
      video.playbackRate = baseRate;
    }
  } else if (decision.action === 'rate') {
    if (Math.abs(video.playbackRate - decision.adjustedRate) >= 0.015) {
      video.playbackRate = decision.adjustedRate;
    }
    setSyncPill(`Bắt kịp ${decision.driftSec > 0 ? '+' : ''}${decision.driftSec.toFixed(1)}s`, 'warn');
  } else {
    if (Math.abs(video.playbackRate - baseRate) >= 0.015) {
      video.playbackRate = baseRate;
    }
    if (syncClient.connected) {
      setSyncPill(state.rttMs !== null ? `${state.rttMs}ms` : 'Đồng bộ', 'ok');
    }
  }

  if (playback.isPlaying) {
    if (video.paused && !fromWatchdog) {
      suppressLocalEvents(650);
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
      suppressLocalEvents(650);
      video.pause();
    }
  }
}

function startDriftWatchdog() {
  stopDriftWatchdog();
  state.driftTimer = window.setInterval(() => {
    if (!state.room || !state.room.playback?.streamUrl) return;
    if (!state.room.playback.isPlaying) return;
    if (!el.videoPlayer || el.videoPlayer.readyState < 3 || el.videoPlayer.seeking || state.pendingRemoteSeek) {
      return;
    }
    applyAuthoritativePlayback(state.room.playback, {
      forceSeek: false,
      allowSourceLoad: false,
      fromWatchdog: true,
    });
  }, 2000);
}

function stopDriftWatchdog() {
  if (state.driftTimer) {
    window.clearInterval(state.driftTimer);
    state.driftTimer = null;
  }
}

// ================= ANTI-SLEEP (WAKE LOCK + KEEP-ALIVE) =================

async function requestScreenWakeLock() {
  if (!('wakeLock' in navigator) || document.visibilityState !== 'visible') return;
  if (state.wakeLockSentinel) return;
  try {
    const sentinel = await navigator.wakeLock.request('screen');
    state.wakeLockSentinel = sentinel;
    sentinel.addEventListener('release', () => {
      if (state.wakeLockSentinel === sentinel) state.wakeLockSentinel = null;
    });
  } catch {
    // Non-fatal
  }
}

async function releaseScreenWakeLock() {
  const sentinel = state.wakeLockSentinel;
  state.wakeLockSentinel = null;
  if (sentinel) {
    try {
      await sentinel.release();
    } catch {
      // Ignore
    }
  }
}

function startRoomKeepAlive() {
  stopRoomKeepAlive();
  state.keepAliveTimer = window.setInterval(() => {
    fetch('/api/ping', { method: 'GET', cache: 'no-store' }).catch(() => {});
  }, 8 * 60 * 1000);
}

function stopRoomKeepAlive() {
  if (state.keepAliveTimer) {
    window.clearInterval(state.keepAliveTimer);
    state.keepAliveTimer = null;
  }
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && state.room) {
    requestScreenWakeLock();
    if ((state.room.members?.length || 0) > 1) {
      syncClient.send({ type: 'sync_request' });
    }
  }
});

// ================= ROOM RENDERERS =================

function renderNowPlaying() {
  if (!state.room) return;
  const p = state.room.playback;
  el.nowPlayingLabel.textContent = p?.streamTitle || (p?.streamUrl ? state.room.name : 'Chưa chọn phim');
}

function enterRoomState(memberId, room) {
  state.memberId = memberId;
  state.room = room;

  el.lobbyView.classList.add('hidden');
  el.roomView.classList.remove('hidden');
  updateBrowserUrl(room.code);

  el.roomTitleDisplay.textContent = room.name;
  el.roomCodeDisplay.textContent = room.code;
  el.sidebarRoomCode.textContent = room.code;

  renderNowPlaying();
  renderMembers();
  renderChatHistory();
  syncRoomMovieCatalog(
    room.playback.movieSlug,
    room.playback.serverName,
    room.playback.episodeName
  );

  applyAuthoritativePlayback(room.playback, { forceSeek: true, allowSourceLoad: true });
  startDriftWatchdog();
  startRoomKeepAlive();
  requestScreenWakeLock();
  window.scrollTo({ top: 0 });
}

function exitToLobby() {
  clearPendingRemoteSeek();
  stopDriftWatchdog();
  stopRoomKeepAlive();
  releaseScreenWakeLock();
  closeCatalogModal();
  player.clearSource();
  player.clearSubtitle();
  el.clearSubtitleBtn.classList.add('hidden');
  state.room = null;
  state.roomMovieDetail = null;
  state.loadedRoomMovieSlug = '';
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
  window.setTimeout(() => node.remove(), 2250);
}

async function copyInviteLink() {
  if (!state.room) return;
  const inviteUrl = `${window.location.origin}/room/${state.room.code}`;
  try {
    await navigator.clipboard.writeText(inviteUrl);
    showToast(`Đã sao chép link mời phòng ${state.room.code}`);
  } catch {
    window.prompt('Sao chép link mời phòng:', inviteUrl);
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

el.createMovieSearch.addEventListener('input', () => {
  window.clearTimeout(lobbySearchTimer);
  const val = el.createMovieSearch.value;
  if (isDirectUrlInput(val)) {
    el.createDirectUrlBtn.classList.remove('hidden');
    return;
  }
  el.createDirectUrlBtn.classList.add('hidden');
  lobbySearchTimer = window.setTimeout(() => refreshLobbyCatalog(val), 280);
});

el.createDirectUrlBtn.addEventListener('click', () => {
  const url = unwrapStreamUrl(el.createMovieSearch.value.trim());
  if (url) selectLobbyDirectUrl(url);
});

el.createServerSelect.addEventListener('change', () => {
  if (!state.createSelection || state.createSelection.type !== 'catalog') return;
  state.createSelection.serverIdx = Number(el.createServerSelect.value) || 0;
  state.createSelection.epIdx = 0;
  populateCreateEpisodePickers();
});

el.createEpisodeSelect.addEventListener('change', () => {
  if (!state.createSelection || state.createSelection.type !== 'catalog') return;
  state.createSelection.epIdx = Number(el.createEpisodeSelect.value) || 0;
  updateCreateSelectedEpisode();
});

el.clearCreateMovieBtn.addEventListener('click', clearCreateMovieSelection);

el.createRoomForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const roomName = el.createRoomName.value.trim();
  const displayName = el.createDisplayName.value.trim();

  if (!state.createSelection && isDirectUrlInput(el.createMovieSearch.value)) {
    selectLobbyDirectUrl(unwrapStreamUrl(el.createMovieSearch.value.trim()));
  }

  if (!roomName || !displayName) {
    showToast('Vui lòng nhập tên phòng và tên người dùng.', { error: true });
    return;
  }
  if (!state.createSelection?.streamUrl) {
    showToast('Hãy chạm chọn một bộ phim bên dưới trước khi tạo phòng.', { error: true });
    el.lobbyMovieGrid.scrollIntoView({ behavior: 'smooth', block: 'start' });
    return;
  }

  saveDisplayName(displayName);
  el.createRoomBtn.disabled = true;

  try {
    const sel = state.createSelection;
    const res = await fetch('/api/rooms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: roomName,
        streamUrl: sel.streamUrl,
        streamTitle: sel.streamTitle || roomName,
        movieSlug: sel.movieSlug || '',
        serverName: sel.serverName || '',
        episodeName: sel.episodeName || '',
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

// Room controls
el.leaveRoomBtn.addEventListener('click', () => {
  syncClient.leaveRoom();
  exitToLobby();
});

el.copyInviteBtn.addEventListener('click', copyInviteLink);
el.sidebarCopyInviteBtn.addEventListener('click', copyInviteLink);

el.resyncBtn.addEventListener('click', () => {
  if (!state.room) return;
  setSyncPill('Đồng bộ…', 'warn');
  syncClient.send({ type: 'sync_request' });
});

el.theaterModeBtn.addEventListener('click', () => {
  const isTheater = el.roomWorkspace.classList.toggle('theater-mode');
  el.theaterModeBtn.textContent = isTheater ? 'Thu gọn' : 'Rạp rộng';
});

el.togglePlayerSettingsBtn.addEventListener('click', () => {
  const hidden = el.playerSettingsDrawer.classList.toggle('hidden');
  el.togglePlayerSettingsBtn.setAttribute('aria-expanded', String(!hidden));
});

el.openCatalogBtn.addEventListener('click', openCatalogModal);
el.emptyOpenCatalogBtn.addEventListener('click', openCatalogModal);
el.episodesOpenCatalogBtn.addEventListener('click', openCatalogModal);
el.closeCatalogModalBtn.addEventListener('click', closeCatalogModal);

el.catalogModal.addEventListener('click', (event) => {
  if (event.target === el.catalogModal) closeCatalogModal();
});

el.modalMovieSearch.addEventListener('input', () => {
  window.clearTimeout(modalSearchTimer);
  const val = el.modalMovieSearch.value;
  if (isDirectUrlInput(val)) {
    el.modalDirectUrlBtn.classList.remove('hidden');
    return;
  }
  el.modalDirectUrlBtn.classList.add('hidden');
  modalSearchTimer = window.setTimeout(() => refreshModalCatalog(val), 280);
});

el.modalDirectUrlBtn.addEventListener('click', () => {
  const url = unwrapStreamUrl(el.modalMovieSearch.value.trim());
  if (url) pickRoomDirectUrl(url);
});

el.prevEpBtn.addEventListener('click', () => {
  const { server, epIdx } = getCurrentServerAndEpisodeIndex();
  if (server && epIdx > 0) playEpisodeByIndex(server, epIdx - 1);
});

el.nextEpBtn.addEventListener('click', () => {
  const { server, epIdx } = getCurrentServerAndEpisodeIndex();
  if (server && epIdx >= 0 && epIdx + 1 < server.episodes.length) {
    playEpisodeByIndex(server, epIdx + 1);
  }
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

// Video sync events
el.videoPlayer.addEventListener('play', () => {
  if (!state.room || isSuppressingLocalEvents()) return;
  syncClient.send({ type: 'playback_action', action: 'play', anchorTime: el.videoPlayer.currentTime });
});

el.videoPlayer.addEventListener('pause', () => {
  if (!state.room || isSuppressingLocalEvents() || el.videoPlayer.seeking) return;
  syncClient.send({ type: 'playback_action', action: 'pause', anchorTime: el.videoPlayer.currentTime });
});

el.videoPlayer.addEventListener('seeked', () => {
  if (!state.room) return;
  // Consume programmatic seeks cleanly even if HLS took >1s to finish loading the segment
  if (state.pendingRemoteSeek) {
    clearPendingRemoteSeek();
    return;
  }
  if (isSuppressingLocalEvents()) return;

  // Ignore minor internal HLS start/discontinuity seeks already matching room time
  const expectedTime = computeTargetTime(state.room.playback, syncClient.getEstimatedServerNowMs());
  if (Math.abs((el.videoPlayer.currentTime || 0) - expectedTime) < 0.75) {
    return;
  }

  const now = Date.now();
  if (now - state.lastSeekBroadcastAt < 350) return;
  state.lastSeekBroadcastAt = now;
  syncClient.send({
    type: 'playback_action',
    action: 'seek',
    anchorTime: el.videoPlayer.currentTime,
    isPlaying: !el.videoPlayer.paused,
  });
});

el.videoPlayer.addEventListener('ended', () => {
  const { server, epIdx } = getCurrentServerAndEpisodeIndex();
  if (server && epIdx >= 0 && epIdx + 1 < server.episodes.length) {
    playEpisodeByIndex(server, epIdx + 1);
  }
});

el.videoPlayer.addEventListener('waiting', () => {
  if (state.room?.playback?.isPlaying) {
    state.wasBuffering = true;
    setSyncPill('Đang đệm…', 'warn');
  }
});

el.videoPlayer.addEventListener('playing', () => {
  if (state.wasBuffering) {
    state.wasBuffering = false;
    if (syncClient.connected) {
      setSyncPill(state.rttMs !== null ? `${state.rttMs}ms` : 'Đồng bộ', 'ok');
    }
  }
});

// Settings drawer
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
  if (event.key === 'Escape' && !el.catalogModal.classList.contains('hidden')) {
    closeCatalogModal();
    return;
  }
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
refreshLobbyCatalog('');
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
