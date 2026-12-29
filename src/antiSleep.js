const DEFAULT_INTERVAL_MS = 10 * 60 * 1000; // 10 minutes (under Render's 15-minute idle spin-down)
const MIN_INTERVAL_MS = 60 * 1000; // 1 minute minimum to avoid self-DDoS
const DEFAULT_TIMEOUT_MS = 10 * 1000;

export function buildAntiSleepPingUrl(rawBaseUrl) {
  if (typeof rawBaseUrl !== 'string') return '';
  const trimmed = rawBaseUrl.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return '';
    }
    if (parsed.pathname === '/' || parsed.pathname === '') {
      parsed.pathname = '/api/ping';
    } else if (!/\/api\/(ping|health)$/i.test(parsed.pathname)) {
      parsed.pathname = `${parsed.pathname.replace(/\/+$/, '')}/api/ping`;
    }
    return parsed.toString();
  } catch {
    return '';
  }
}

export function createAntiSleepController({
  enabled = process.env.ANTI_SLEEP_ENABLED !== 'false',
  targetBaseUrl = process.env.ANTI_SLEEP_URL || process.env.RENDER_EXTERNAL_URL || '',
  intervalMs = Number(process.env.ANTI_SLEEP_INTERVAL_MS) || DEFAULT_INTERVAL_MS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  minIntervalMs = MIN_INTERVAL_MS,
  fetchImpl = fetch,
} = {}) {
  const safeIntervalMs = Math.max(
    minIntervalMs,
    Number.isFinite(intervalMs) && intervalMs > 0 ? Math.floor(intervalMs) : DEFAULT_INTERVAL_MS
  );
  const pingUrl = buildAntiSleepPingUrl(targetBaseUrl);

  let timer = null;
  let pingCount = 0;
  let lastPingAt = null;
  let lastStatus = null;
  let lastError = null;
  let inFlight = false;

  async function pingOnce() {
    if (!pingUrl || inFlight) {
      return getStatus();
    }
    inFlight = true;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const res = await fetchImpl(pingUrl, {
        method: 'GET',
        headers: {
          'User-Agent': 'WatchTogetherM3U8-AntiSleep/1.0',
          'Cache-Control': 'no-cache',
        },
        signal: controller.signal,
      });
      pingCount += 1;
      lastPingAt = Date.now();
      lastStatus = res.status;
      lastError = res.ok ? null : `HTTP ${res.status}`;
    } catch (err) {
      pingCount += 1;
      lastPingAt = Date.now();
      lastStatus = 0;
      lastError = err?.name === 'AbortError' ? 'timeout' : err?.message || 'network_error';
    } finally {
      clearTimeout(timeoutId);
      inFlight = false;
    }

    return getStatus();
  }

  function start() {
    if (!enabled || !pingUrl || timer) {
      return false;
    }
    timer = setInterval(() => {
      pingOnce().catch(() => {});
    }, safeIntervalMs);
    timer.unref?.();
    return true;
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  function getStatus() {
    return {
      enabled: Boolean(enabled),
      active: Boolean(timer),
      pingUrl: pingUrl || null,
      intervalMs: safeIntervalMs,
      pingCount,
      lastPingAt,
      lastStatus,
      lastError,
    };
  }

  return {
    start,
    stop,
    pingOnce,
    getStatus,
  };
}
