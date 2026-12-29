import dns from 'node:dns/promises';
import net from 'node:net';
import { Readable } from 'node:stream';

const MAX_REDIRECTS = 3;
const FETCH_TIMEOUT_MS = 15000;
const MAX_PLAYLIST_BYTES = 2 * 1024 * 1024; // 2 MB
const MAX_SEGMENT_BYTES = 25 * 1024 * 1024; // 25 MB

/**
 * Check whether an IPv4 address belongs to loopback, private, link-local,
 * carrier-grade NAT, multicast, or reserved ranges.
 */
export function isBlockedIPv4(ip) {
  const parts = ip.split('.').map((part) => Number(part));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b, c] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return true; // TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast & reserved
  return false;
}

/**
 * Check whether an IPv6 address (including IPv4-mapped IPv6) is non-public.
 */
export function isBlockedIPv6(ip) {
  const normalized = ip.toLowerCase().split('%')[0];
  if (normalized === '::' || normalized === '::1') return true;
  if (normalized.startsWith('::ffff:')) {
    const mapped = normalized.slice(7);
    if (net.isIPv4(mapped)) {
      return isBlockedIPv4(mapped);
    }
    return true;
  }
  if (normalized.startsWith('fc') || normalized.startsWith('fd')) return true; // ULA fc00::/7
  if (/^fe[89ab]/.test(normalized)) return true; // link-local fe80::/10
  if (normalized.startsWith('ff')) return true; // multicast
  if (normalized.startsWith('2001:db8:')) return true; // documentation
  return false;
}

export function isBlockedIP(ip) {
  const kind = net.isIP(ip);
  if (kind === 4) return isBlockedIPv4(ip);
  if (kind === 6) return isBlockedIPv6(ip);
  return true;
}

/**
 * Parse and validate an external HTTP(S) URL and verify every resolved DNS address is public.
 */
export async function validatePublicHttpUrl(rawUrl, lookupFn = dns.lookup) {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0 || rawUrl.length > 2048) {
    throw new Error('URL không hợp lệ hoặc quá dài.');
  }

  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Định dạng URL không hợp lệ.');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Chỉ hỗ trợ giao thức http:// hoặc https://.');
  }

  if (parsed.username || parsed.password) {
    throw new Error('Không hỗ trợ URL có thông tin đăng nhập nhúng.');
  }

  const host = parsed.hostname.toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error('Tên miền nội bộ không được phép.');
  }

  if (net.isIP(host)) {
    if (isBlockedIP(host)) {
      throw new Error('Địa chỉ IP nội bộ hoặc bị hạn chế không được phép.');
    }
    return parsed;
  }

  let records;
  try {
    records = await lookupFn(host, { all: true, verbatim: true });
  } catch {
    throw new Error('Không thể phân giải tên miền nguồn phát.');
  }

  if (!Array.isArray(records) || records.length === 0) {
    throw new Error('Không tìm thấy địa chỉ IP cho tên miền nguồn phát.');
  }

  for (const record of records) {
    if (!record || !record.address || isBlockedIP(record.address)) {
      throw new Error('Nguồn phát trỏ tới địa chỉ mạng nội bộ không được phép.');
    }
  }

  return parsed;
}

/**
 * Determine whether a response looks like an HLS playlist (.m3u8).
 */
export function isM3u8Resource(urlObj, contentType = '') {
  const ct = String(contentType).toLowerCase();
  if (
    ct.includes('application/vnd.apple.mpegurl') ||
    ct.includes('application/x-mpegurl') ||
    ct.includes('audio/mpegurl') ||
    ct.includes('audio/x-mpegurl')
  ) {
    return true;
  }
  return /\.m3u8?$/i.test(urlObj.pathname);
}

/**
 * Rewrite every segment, variant playlist, and tag URI="..." inside an m3u8 playlist
 * so subsequent requests go through proxyBasePath.
 */
export function rewriteM3u8Playlist(playlistText, baseUrl, proxyBasePath = '/api/hls-proxy') {
  const base = typeof baseUrl === 'string' ? new URL(baseUrl) : baseUrl;

  const toProxiedUrl = (rawRef) => {
    const trimmed = rawRef.trim();
    if (!trimmed) return rawRef;
    try {
      const resolved = new URL(trimmed, base);
      if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') {
        return rawRef;
      }
      return `${proxyBasePath}?url=${encodeURIComponent(resolved.toString())}`;
    } catch {
      return rawRef;
    }
  };

  const lines = playlistText.split(/\r?\n/);
  const rewritten = lines.map((line) => {
    const trimmed = line.trim();
    if (!trimmed) {
      return line;
    }
    if (trimmed.startsWith('#')) {
      // Rewrite URI="..." attributes inside #EXT-X-KEY, #EXT-X-MAP, #EXT-X-MEDIA, #EXT-X-I-FRAME-STREAM-INF, etc.
      return line.replace(/URI="([^"]+)"/g, (_, uri) => `URI="${toProxiedUrl(uri)}"`);
    }
    return toProxiedUrl(trimmed);
  });

  return rewritten.join('\n');
}

/**
 * Fetch an external URL safely with manual redirect validation so redirects
 * cannot hop to private or metadata endpoints.
 */
async function fetchSafeWithRedirects(initialUrl, rangeHeader) {
  let currentUrl = await validatePublicHttpUrl(initialUrl);

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

    const headers = {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      Accept: '*/*',
      Referer: `${currentUrl.origin}/`,
    };
    if (rangeHeader && /^bytes=\d*-\d*$/.test(rangeHeader)) {
      headers.Range = rangeHeader;
    }

    let response;
    try {
      response = await fetch(currentUrl.toString(), {
        method: 'GET',
        headers,
        redirect: 'manual',
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location) {
        throw new Error('Nguồn phát chuyển hướng thiếu đích.');
      }
      if (hop === MAX_REDIRECTS) {
        throw new Error('Quá nhiều lần chuyển hướng từ nguồn phát.');
      }
      const nextUrl = new URL(location, currentUrl).toString();
      currentUrl = await validatePublicHttpUrl(nextUrl);
      continue;
    }

    return { response, finalUrl: currentUrl };
  }

  throw new Error('Không thể tải nguồn phát.');
}

export function looksLikeM3u8Content(text) {
  return typeof text === 'string' && text.trimStart().startsWith('#EXTM3U');
}

/**
 * Express route handler for GET /api/hls-proxy?url=<encoded>
 */
export function createHlsProxyHandler({ enabled = true } = {}) {
  return async function hlsProxyHandler(req, res) {
    if (!enabled) {
      res.status(403).json({ error: 'HLS proxy đang tắt trên máy chủ này.' });
      return;
    }

    const rawUrl = req.query.url;
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
      res.status(400).json({ error: 'Thiếu tham số url.' });
      return;
    }

    try {
      const { response, finalUrl } = await fetchSafeWithRedirects(
        rawUrl.trim(),
        req.headers.range
      );

      if (!response.ok && response.status !== 206) {
        res.status(502).json({
          error: `Nguồn phát phản hồi mã lỗi HTTP ${response.status}.`,
        });
        return;
      }

      const contentType = response.headers.get('content-type') || 'application/octet-stream';
      const contentEncoding = response.headers.get('content-encoding') || '';
      const contentLengthHeader = Number(response.headers.get('content-length') || 0);
      const declaredPlaylist = isM3u8Resource(finalUrl, contentType);
      const maybeDisguisedPlaylist =
        !declaredPlaylist &&
        !req.headers.range &&
        (contentType.toLowerCase().includes('text/') ||
          contentType.toLowerCase().includes('octet-stream')) &&
        (contentLengthHeader === 0 || contentLengthHeader <= MAX_PLAYLIST_BYTES);

      if (declaredPlaylist) {
        if (contentLengthHeader > MAX_PLAYLIST_BYTES) {
          res.status(413).json({ error: 'Tệp playlist m3u8 vượt quá giới hạn kích thước.' });
          return;
        }
        const text = await response.text();
        if (Buffer.byteLength(text, 'utf8') > MAX_PLAYLIST_BYTES) {
          res.status(413).json({ error: 'Tệp playlist m3u8 vượt quá giới hạn kích thước.' });
          return;
        }
        if (/^\s*<(?:!doctype|html)\b/i.test(text)) {
          res.status(422).json({
            error: 'Link trả về trang HTML thay vì tệp playlist .m3u8 trực tiếp.',
          });
          return;
        }
        const rewritten = rewriteM3u8Playlist(text, finalUrl, '/api/hls-proxy');
        res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.status(200).send(rewritten);
        return;
      }

      if (contentLengthHeader > MAX_SEGMENT_BYTES) {
        res.status(413).json({ error: 'Phân đoạn video vượt quá giới hạn 25MB.' });
        return;
      }

      if (!response.body) {
        res.setHeader('Content-Type', contentType);
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.status(response.status).end();
        return;
      }

      // Inspect first chunk for disguised #EXTM3U playlists (e.g. .txt or extensionless URLs)
      if (maybeDisguisedPlaylist) {
        const reader = response.body.getReader();
        const first = await reader.read();
        const firstChunk = first.value ? Buffer.from(first.value) : Buffer.alloc(0);
        const headSample = firstChunk.subarray(0, 64).toString('utf8');

        if (looksLikeM3u8Content(headSample)) {
          const chunks = [firstChunk];
          let totalBytes = firstChunk.length;
          while (!first.done) {
            const next = await reader.read();
            if (next.done) break;
            const buf = Buffer.from(next.value);
            totalBytes += buf.length;
            if (totalBytes > MAX_PLAYLIST_BYTES) {
              reader.cancel().catch(() => {});
              res.status(413).json({ error: 'Tệp playlist m3u8 vượt quá giới hạn kích thước.' });
              return;
            }
            chunks.push(buf);
          }
          const playlistText = Buffer.concat(chunks).toString('utf8');
          const rewritten = rewriteM3u8Playlist(playlistText, finalUrl, '/api/hls-proxy');
          res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
          res.setHeader('Cache-Control', 'no-store');
          res.setHeader('Access-Control-Allow-Origin', '*');
          res.status(200).send(rewritten);
          return;
        }

        // Not a playlist — forward the peeked first chunk plus the remaining stream
        res.setHeader('Content-Type', contentType);
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Cache-Control', 'public, max-age=60');
        const contentRange = response.headers.get('content-range');
        if (contentRange) {
          res.setHeader('Content-Range', contentRange);
        }
        if (contentLengthHeader > 0 && !contentEncoding) {
          res.setHeader('Content-Length', String(contentLengthHeader));
        }
        res.status(response.status);
        if (firstChunk.length > 0) {
          res.write(firstChunk);
        }
        let transferred = firstChunk.length;
        try {
          while (!first.done) {
            const next = await reader.read();
            if (next.done) break;
            const buf = Buffer.from(next.value);
            transferred += buf.length;
            if (transferred > MAX_SEGMENT_BYTES) {
              reader.cancel().catch(() => {});
              res.end();
              return;
            }
            res.write(buf);
          }
          res.end();
        } catch {
          res.end();
        }
        return;
      }

      res.setHeader('Content-Type', contentType);
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Cache-Control', 'public, max-age=60');
      const contentRange = response.headers.get('content-range');
      if (contentRange) {
        res.setHeader('Content-Range', contentRange);
      }
      if (contentLengthHeader > 0 && !contentEncoding) {
        res.setHeader('Content-Length', String(contentLengthHeader));
      }
      res.status(response.status);

      let transferred = 0;
      const nodeStream = Readable.fromWeb(response.body);
      nodeStream.on('data', (chunk) => {
        transferred += chunk.length;
        if (transferred > MAX_SEGMENT_BYTES) {
          nodeStream.destroy(new Error('Segment exceeded max size'));
        }
      });
      nodeStream.on('error', () => {
        if (!res.headersSent) {
          res.status(502).end();
        } else {
          res.end();
        }
      });
      nodeStream.pipe(res);
    } catch (error) {
      const msg = error?.name === 'AbortError'
        ? 'Hết thời gian chờ kết nối tới nguồn phát.'
        : error?.message || 'Không thể tải nguồn phát qua proxy.';
      if (!res.headersSent) {
        res.status(400).json({ error: msg });
      }
    }
  };
}
