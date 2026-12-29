import { unwrapStreamUrl } from './roomManager.js';

const DEFAULT_API_BASE = 'https://phimapi.com';
const DEFAULT_IMG_CDN = 'https://phimimg.com';
const FETCH_TIMEOUT_MS = 10000;
const SEARCH_CACHE_TTL_MS = 60 * 1000;
const DETAIL_CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_CACHE_ENTRIES = 120;

const cache = new Map();

function getCached(key) {
  const entry = cache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    cache.delete(key);
    return null;
  }
  return entry.value;
}

function setCached(key, value, ttlMs) {
  if (cache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) cache.delete(oldestKey);
  }
  cache.set(key, { value, expiresAt: Date.now() + ttlMs });
}

export function normalizeImageUrl(rawPath, cdnBase = DEFAULT_IMG_CDN) {
  if (typeof rawPath !== 'string') return '';
  const trimmed = rawPath.trim();
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  const base = String(cdnBase || DEFAULT_IMG_CDN).replace(/\/+$/, '');
  const rel = trimmed.replace(/^\/+/, '');
  return `${base}/${rel}`;
}

export function normalizeMovieCard(item, cdnBase = DEFAULT_IMG_CDN) {
  if (!item || typeof item !== 'object' || !item.slug) return null;
  return {
    slug: String(item.slug),
    name: String(item.name || item.origin_name || item.slug),
    originName: String(item.origin_name || ''),
    year: item.year ? Number(item.year) : null,
    quality: String(item.quality || ''),
    lang: String(item.lang || ''),
    episodeCurrent: String(item.episode_current || ''),
    time: String(item.time || ''),
    poster: normalizeImageUrl(item.poster_url || item.thumb_url || '', cdnBase),
    thumb: normalizeImageUrl(item.thumb_url || item.poster_url || '', cdnBase),
  };
}

export function normalizeMovieDetailPayload(payload) {
  if (!payload || typeof payload !== 'object') {
    throw new Error('Dữ liệu chi tiết phim không hợp lệ.');
  }

  // Support both classic /phim/{slug} ({ movie, episodes }) and /v1/api/phim/{slug} ({ data: { item } })
  const rawMovie = payload.movie || payload.data?.item;
  const rawEpisodes = Array.isArray(payload.episodes)
    ? payload.episodes
    : Array.isArray(payload.data?.item?.episodes)
      ? payload.data.item.episodes
      : [];

  if (!rawMovie || !rawMovie.slug) {
    throw new Error('Không tìm thấy thông tin phim.');
  }

  const cdnBase = payload.data?.APP_DOMAIN_CDN_IMAGE || DEFAULT_IMG_CDN;
  const movie = normalizeMovieCard(rawMovie, cdnBase);

  const servers = [];
  for (const srv of rawEpisodes) {
    if (!srv || !Array.isArray(srv.server_data)) continue;
    const episodes = [];
    for (const ep of srv.server_data) {
      if (!ep) continue;
      const m3u8 = unwrapStreamUrl(ep.link_m3u8 || ep.link_embed || '');
      if (!m3u8) continue;
      episodes.push({
        name: String(ep.name || ep.slug || `Tập ${episodes.length + 1}`),
        slug: String(ep.slug || `ep-${episodes.length + 1}`),
        m3u8,
      });
    }
    if (episodes.length > 0) {
      servers.push({
        serverName: String(srv.server_name || `Server ${servers.length + 1}`),
        episodes,
      });
    }
  }

  return { movie, servers };
}

export function normalizeMovieListPayload(payload) {
  if (!payload || typeof payload !== 'object') return [];
  const cdnBase =
    payload.data?.APP_DOMAIN_CDN_IMAGE ||
    payload.pathImage ||
    DEFAULT_IMG_CDN;
  const rawItems = Array.isArray(payload.data?.items)
    ? payload.data.items
    : Array.isArray(payload.items)
      ? payload.items
      : [];

  return rawItems.map((item) => normalizeMovieCard(item, cdnBase)).filter(Boolean);
}

async function fetchJsonWithTimeout(url, fetchImpl = fetch) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'User-Agent': 'WatchTogetherM3U8/1.0',
      },
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`API phim phản hồi lỗi HTTP ${res.status}.`);
    }
    return await res.json();
  } catch (err) {
    if (err?.name === 'AbortError') {
      throw new Error('Hết thời gian chờ kết nối tới kho phim.');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export function createMovieApiClient({
  apiBase = process.env.MOVIE_API_BASE || DEFAULT_API_BASE,
  fetchImpl = fetch,
} = {}) {
  const base = String(apiBase).replace(/\/+$/, '');

  return {
    async searchMovies(keyword, { limit = 12, page = 1 } = {}) {
      const q = String(keyword || '').trim();
      if (!q) return [];
      const safeLimit = Math.min(24, Math.max(1, Number(limit) || 12));
      const safePage = Math.max(1, Number(page) || 1);
      const cacheKey = `search:${q.toLowerCase()}:${safeLimit}:${safePage}`;
      const hit = getCached(cacheKey);
      if (hit) return hit;

      const url = `${base}/v1/api/tim-kiem?keyword=${encodeURIComponent(q)}&limit=${safeLimit}&page=${safePage}`;
      const payload = await fetchJsonWithTimeout(url, fetchImpl);
      const items = normalizeMovieListPayload(payload);
      setCached(cacheKey, items, SEARCH_CACHE_TTL_MS);
      return items;
    },

    async getLatestMovies({ page = 1 } = {}) {
      const safePage = Math.max(1, Number(page) || 1);
      const cacheKey = `latest:${safePage}`;
      const hit = getCached(cacheKey);
      if (hit) return hit;

      const url = `${base}/danh-sach/phim-moi-cap-nhat-v3?page=${safePage}`;
      const payload = await fetchJsonWithTimeout(url, fetchImpl);
      const items = normalizeMovieListPayload(payload).slice(0, 12);
      setCached(cacheKey, items, SEARCH_CACHE_TTL_MS);
      return items;
    },

    async getMovieDetail(slug) {
      const cleanSlug = String(slug || '').trim();
      if (!/^[a-z0-9-]+$/i.test(cleanSlug)) {
        throw new Error('Slug phim không hợp lệ.');
      }
      const cacheKey = `detail:${cleanSlug.toLowerCase()}`;
      const hit = getCached(cacheKey);
      if (hit) return hit;

      const url = `${base}/phim/${encodeURIComponent(cleanSlug)}`;
      const payload = await fetchJsonWithTimeout(url, fetchImpl);
      const detail = normalizeMovieDetailPayload(payload);
      setCached(cacheKey, detail, DETAIL_CACHE_TTL_MS);
      return detail;
    },
  };
}
