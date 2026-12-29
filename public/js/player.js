/**
 * HLS (.m3u8) video player controller wrapping hls.js and native Safari HLS.
 * Handles quality switching, multi-audio track switching, local SRT/VTT subtitles,
 * and clean error reporting with CORS proxy retry hints.
 */

const WRAPPER_URL_PARAM_KEYS = ['url', 'src', 'file', 'm3u8', 'stream', 'link', 'source'];

export function unwrapStreamUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return '';
  let current = rawUrl.trim();
  if (!current) return '';

  for (let depth = 0; depth < 2; depth += 1) {
    let parsed;
    try {
      parsed = new URL(current);
    } catch {
      return current;
    }
    if (/\.m3u8?$/i.test(parsed.pathname)) {
      return parsed.toString();
    }
    let extracted = '';
    for (const key of WRAPPER_URL_PARAM_KEYS) {
      const val = parsed.searchParams.get(key);
      if (val && /^https?:\/\//i.test(val.trim())) {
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
    if (!extracted) return parsed.toString();
    current = extracted;
  }
  return current;
}

export function convertSrtToVtt(srtText) {
  const cleaned = String(srtText || '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');

  const vttBody = cleaned
    .split('\n')
    .map((line) => {
      // Convert 00:01:23,456 --> 00:01:26,789 into WebVTT dot format
      if (/^\d{2}:\d{2}:\d{2},\d{3}\s*-->\s*\d{2}:\d{2}:\d{2},\d{3}/.test(line)) {
        return line.replace(/,/g, '.');
      }
      return line;
    })
    .join('\n');

  return `WEBVTT\n\n${vttBody}`;
}

export class HlsCinemaPlayer {
  constructor(videoEl, callbacks = {}) {
    this.video = videoEl;
    this.callbacks = callbacks;
    this.hls = null;
    this.currentUrl = '';
    this.currentUseProxy = false;
    this.subtitleObjectUrl = null;
    this.subtitleTrackEl = null;
  }

  buildResolvedUrl(rawUrl, useProxy) {
    const cleanUrl = unwrapStreamUrl(rawUrl);
    if (!cleanUrl) return '';
    if (useProxy) {
      return `/api/hls-proxy?url=${encodeURIComponent(cleanUrl)}`;
    }
    return cleanUrl;
  }

  destroyHls() {
    if (this.hls) {
      this.hls.destroy();
      this.hls = null;
    }
  }

  clearSource() {
    this.destroyHls();
    this.currentUrl = '';
    this.currentUseProxy = false;
    this.video.pause();
    this.video.removeAttribute('src');
    this.video.load();
    this.callbacks.onLevelsChange?.([]);
    this.callbacks.onAudioTracksChange?.([]);
  }

  load(rawUrl, { useProxy = false, startPosition = 0 } = {}) {
    const cleanUrl = unwrapStreamUrl(rawUrl);
    const resolvedUrl = this.buildResolvedUrl(cleanUrl, useProxy);
    if (!resolvedUrl) {
      this.clearSource();
      return;
    }

    this.currentUrl = cleanUrl;
    this.currentUseProxy = Boolean(useProxy);
    if (!useProxy) {
      this.autoProxyRetried = false;
    }
    this.destroyHls();
    this.callbacks.onErrorClear?.();

    const HlsLib = window.Hls;
    const isHlsSupported = Boolean(HlsLib && typeof HlsLib.isSupported === 'function' && HlsLib.isSupported());

    if (isHlsSupported) {
      const hls = new HlsLib({
        enableWorker: true,
        lowLatencyMode: false,
        startFragPrefetch: true,
        backBufferLength: 60,
        maxBufferLength: 30,
        maxMaxBufferLength: 60,
        maxBufferHole: 0.6,
        nudgeOffset: 0.15,
        nudgeMaxRetry: 5,
        manifestLoadingTimeOut: 12000,
        fragLoadingTimeOut: 15000,
        startPosition: Math.max(0, startPosition || 0),
      });

      hls.on(HlsLib.Events.MANIFEST_PARSED, (_event, data) => {
        const levels = (data?.levels || []).map((lvl, idx) => ({
          index: idx,
          height: lvl.height || 0,
          bitrate: lvl.bitrate || 0,
          label: lvl.height
            ? `${lvl.height}p${lvl.bitrate ? ` (${Math.round(lvl.bitrate / 1000)} kbps)` : ''}`
            : `Mức ${idx + 1}`,
        }));
        this.callbacks.onLevelsChange?.(levels);
        this.callbacks.onReady?.();
      });

      hls.on(HlsLib.Events.AUDIO_TRACKS_UPDATED, (_event, data) => {
        const tracks = (data?.audioTracks || []).map((t, idx) => ({
          index: idx,
          name: t.name || t.lang || `Âm thanh ${idx + 1}`,
        }));
        this.callbacks.onAudioTracksChange?.(tracks);
      });

      hls.on(HlsLib.Events.ERROR, (_event, data) => {
        if (!data?.fatal) return;

        if (data.type === HlsLib.ErrorTypes.MEDIA_ERROR) {
          hls.recoverMediaError();
          return;
        }

        const likelyCorsOrNetwork =
          data.type === HlsLib.ErrorTypes.NETWORK_ERROR && !this.currentUseProxy;

        // Seamless automatic 1-time fallback through HLS CORS proxy
        if (likelyCorsOrNetwork && !this.autoProxyRetried && this.callbacks.onAutoProxyFallback) {
          this.autoProxyRetried = true;
          this.callbacks.onAutoProxyFallback(this.currentUrl);
          this.load(this.currentUrl, { useProxy: true, startPosition });
          return;
        }

        const detail = data.details || data.type || 'unknown';
        let message;
        if (detail === 'manifestParsingError') {
          message =
            'Link này không trả về tệp playlist #EXTM3U hợp lệ (có thể là trang HTML hoặc link đã hết hạn).';
        } else if (likelyCorsOrNetwork) {
          message = `Không tải được nguồn video (${detail}). Thử lại qua Proxy.`;
        } else {
          message = `Lỗi phát nguồn video (${detail}). Kiểm tra lại link .m3u8.`;
        }

        this.callbacks.onError?.({
          message,
          suggestProxy: likelyCorsOrNetwork || (!this.currentUseProxy && detail === 'manifestLoadError'),
        });
      });

      hls.loadSource(resolvedUrl);
      hls.attachMedia(this.video);
      this.hls = hls;
      return;
    }

    // Native HLS fallback (Safari / iOS)
    if (this.video.canPlayType('application/vnd.apple.mpegurl')) {
      const onNativeError = () => {
        if (!this.currentUseProxy && !this.autoProxyRetried && this.callbacks.onAutoProxyFallback) {
          this.autoProxyRetried = true;
          this.callbacks.onAutoProxyFallback(this.currentUrl);
          this.load(this.currentUrl, { useProxy: true, startPosition });
          return;
        }
        this.callbacks.onError?.({
          message: 'Không tải được nguồn video trên trình duyệt này. Kiểm tra lại link .m3u8.',
          suggestProxy: !this.currentUseProxy,
        });
      };

      this.video.addEventListener('error', onNativeError, { once: true });
      this.video.addEventListener(
        'loadedmetadata',
        () => {
          this.video.removeEventListener('error', onNativeError);
          if (startPosition > 0 && Number.isFinite(this.video.duration)) {
            this.video.currentTime = Math.min(startPosition, this.video.duration);
          }
          this.callbacks.onLevelsChange?.([]);
          this.callbacks.onReady?.();
        },
        { once: true }
      );
      this.video.src = resolvedUrl;
      this.video.load();
      return;
    }

    this.callbacks.onError?.({
      message: 'Trình duyệt hiện tại không hỗ trợ phát HLS (.m3u8).',
      suggestProxy: false,
    });
  }

  setQualityLevel(levelIndex) {
    if (!this.hls) return;
    this.hls.currentLevel = Number(levelIndex);
  }

  setAudioTrack(trackIndex) {
    if (!this.hls) return;
    this.hls.audioTrack = Number(trackIndex);
  }

  async loadSubtitleFile(file) {
    if (!file) return;
    const rawText = await file.text();
    const isSrt = file.name.toLowerCase().endsWith('.srt') || !rawText.trimStart().startsWith('WEBVTT');
    const vttContent = isSrt ? convertSrtToVtt(rawText) : rawText;

    this.clearSubtitle();
    const blob = new Blob([vttContent], { type: 'text/vtt;charset=utf-8' });
    this.subtitleObjectUrl = URL.createObjectURL(blob);

    const track = document.createElement('track');
    track.kind = 'subtitles';
    track.label = file.name;
    track.srclang = 'vi';
    track.src = this.subtitleObjectUrl;
    track.default = true;
    this.video.appendChild(track);
    this.subtitleTrackEl = track;

    // Activate immediately
    if (track.track) {
      track.track.mode = 'showing';
    }
  }

  clearSubtitle() {
    if (this.subtitleTrackEl) {
      this.subtitleTrackEl.remove();
      this.subtitleTrackEl = null;
    }
    if (this.subtitleObjectUrl) {
      URL.revokeObjectURL(this.subtitleObjectUrl);
      this.subtitleObjectUrl = null;
    }
  }
}
