/**
 * Pure playback synchronization math.
 * Units:
 *   - playback positions (anchorTime, currentTime): seconds (finite >= 0)
 *   - timestamps (anchorServerMs, nowServerMs): milliseconds since epoch
 *   - playbackRate: multiplier (0.25 .. 4.0)
 */

export const MIN_PLAYBACK_RATE = 0.25;
export const MAX_PLAYBACK_RATE = 4.0;
export const SOFT_DRIFT_THRESHOLD_SEC = 0.65;
export const HARD_SEEK_THRESHOLD_SEC = 3.0;

/**
 * Clamp and validate playback rate.
 */
export function sanitizePlaybackRate(rate) {
  if (typeof rate !== 'number' || !Number.isFinite(rate)) {
    return 1;
  }
  return Math.min(MAX_PLAYBACK_RATE, Math.max(MIN_PLAYBACK_RATE, rate));
}

/**
 * Clamp and validate playback timestamp in seconds.
 */
export function sanitizeMediaTime(seconds) {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) {
    return 0;
  }
  // Cap at 48 hours to reject absurd values
  return Math.min(172800, seconds);
}

/**
 * Compute authoritative playback position at nowServerMs.
 */
export function computeTargetTime(playback, nowServerMs) {
  if (!playback || typeof playback !== 'object') {
    return 0;
  }
  const anchorTime = sanitizeMediaTime(playback.anchorTime);
  if (!playback.isPlaying) {
    return anchorTime;
  }
  const anchorServerMs = Number.isFinite(playback.anchorServerMs)
    ? playback.anchorServerMs
    : nowServerMs;
  const elapsedSec = Math.max(0, (nowServerMs - anchorServerMs) / 1000);
  const rate = sanitizePlaybackRate(playback.playbackRate);
  return sanitizeMediaTime(anchorTime + elapsedSec * rate);
}

/**
 * Decide how a client player should converge toward the authoritative target time.
 * Returns:
 *   { action: 'none' | 'rate' | 'seek', targetTime, driftSec, adjustedRate }
 */
export function evaluateDriftCorrection({
  localTime,
  targetTime,
  baseRate = 1,
  isPlaying = false,
  forceSeek = false,
}) {
  const safeLocal = sanitizeMediaTime(localTime);
  const safeTarget = sanitizeMediaTime(targetTime);
  const safeBaseRate = sanitizePlaybackRate(baseRate);
  const driftSec = safeTarget - safeLocal;
  const absDrift = Math.abs(driftSec);

  if (forceSeek || !isPlaying) {
    if (absDrift >= SOFT_DRIFT_THRESHOLD_SEC || forceSeek) {
      return {
        action: 'seek',
        targetTime: safeTarget,
        driftSec,
        adjustedRate: safeBaseRate,
      };
    }
    return {
      action: 'none',
      targetTime: safeTarget,
      driftSec,
      adjustedRate: safeBaseRate,
    };
  }

  if (absDrift >= HARD_SEEK_THRESHOLD_SEC) {
    return {
      action: 'seek',
      targetTime: safeTarget,
      driftSec,
      adjustedRate: safeBaseRate,
    };
  }

  if (absDrift >= SOFT_DRIFT_THRESHOLD_SEC) {
    // Use 2 discrete, stable rate steps (+4% or +7%) to avoid decoder jitter from constant micro-changes
    const delta = absDrift >= 1.5 ? 0.07 : 0.04;
    const factor = driftSec > 0 ? 1 + delta : 1 - delta;
    return {
      action: 'rate',
      targetTime: safeTarget,
      driftSec,
      adjustedRate: Number(sanitizePlaybackRate(safeBaseRate * factor).toFixed(3)),
    };
  }

  return {
    action: 'none',
    targetTime: safeTarget,
    driftSec,
    adjustedRate: safeBaseRate,
  };
}
