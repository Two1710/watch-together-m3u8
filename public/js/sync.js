/**
 * Low-latency WebSocket transport with NTP-style minimum-RTT clock offset filter
 * and automatic exponential-backoff reconnect.
 */

const BURST_PING_COUNT = 4;
const BURST_PING_SPACING_MS = 160;
const STEADY_PING_INTERVAL_MS = 6000;
const CLOCK_WINDOW_SIZE = 8;

export class RoomSyncClient {
  constructor(handlers = {}) {
    this.handlers = handlers;
    this.ws = null;
    this.memberId = null;
    this.connected = false;
    this.clockOffsetMs = 0; // serverNowMs - clientNowMs
    this.rttMs = null;
    this.clockSamples = []; // [{ rtt, offset }]
    this.reconnectAttempt = 0;
    this.reconnectTimer = null;
    this.pingTimer = null;
    this.burstTimers = [];
    this.desiredRoom = null; // { roomCode, displayName, passcode }
  }

  getEstimatedServerNowMs() {
    return Date.now() + this.clockOffsetMs;
  }

  connect() {
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${proto}//${window.location.host}/ws`;
    const ws = new WebSocket(wsUrl);
    this.ws = ws;

    ws.addEventListener('open', () => {
      this.connected = true;
      this.reconnectAttempt = 0;
      this.clockSamples = [];
      this.handlers.onConnectionChange?.('connected');
      this.startClockBurst();
      this.startPingLoop();

      if (this.desiredRoom) {
        this.send({
          type: 'join_room',
          roomCode: this.desiredRoom.roomCode,
          displayName: this.desiredRoom.displayName,
          passcode: this.desiredRoom.passcode || '',
        });
      }
    });

    ws.addEventListener('message', (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }

      if (msg.type === 'welcome') {
        this.memberId = msg.memberId;
        if (typeof msg.serverNowMs === 'number' && this.clockSamples.length === 0) {
          this.clockOffsetMs = msg.serverNowMs - Date.now();
        }
        return;
      }

      if (msg.type === 'pong') {
        const now = Date.now();
        const rtt = Math.max(0, now - msg.clientSentMs);
        const estimatedOffset = msg.serverNowMs + rtt / 2 - now;

        this.clockSamples.push({ rtt, offset: estimatedOffset });
        if (this.clockSamples.length > CLOCK_WINDOW_SIZE) {
          this.clockSamples.shift();
        }

        // NTP-style filter: average the lowest-RTT half of recent samples to reject jitter spikes
        const sorted = [...this.clockSamples].sort((a, b) => a.rtt - b.rtt);
        const bestCount = Math.max(1, Math.ceil(sorted.length / 2));
        const bestSlice = sorted.slice(0, bestCount);
        const avgOffset = bestSlice.reduce((sum, s) => sum + s.offset, 0) / bestSlice.length;

        this.clockOffsetMs = avgOffset;
        this.rttMs = Math.round(sorted[0].rtt);
        this.handlers.onClockSample?.({
          rttMs: this.rttMs,
          latestRttMs: Math.round(rtt),
          offsetMs: Math.round(this.clockOffsetMs),
        });
        return;
      }

      this.handlers.onMessage?.(msg);
    });

    ws.addEventListener('close', () => {
      this.connected = false;
      this.stopPingLoop();
      this.handlers.onConnectionChange?.('disconnected');
      this.scheduleReconnect();
    });

    ws.addEventListener('error', () => {
      // Close event handles reconnect
    });
  }

  startClockBurst() {
    this.clearBurstTimers();
    this.sendPing();
    for (let i = 1; i < BURST_PING_COUNT; i += 1) {
      const t = window.setTimeout(() => this.sendPing(), i * BURST_PING_SPACING_MS);
      this.burstTimers.push(t);
    }
  }

  clearBurstTimers() {
    for (const t of this.burstTimers) {
      window.clearTimeout(t);
    }
    this.burstTimers = [];
  }

  startPingLoop() {
    this.stopPingLoop();
    this.pingTimer = window.setInterval(() => this.sendPing(), STEADY_PING_INTERVAL_MS);
  }

  stopPingLoop() {
    this.clearBurstTimers();
    if (this.pingTimer) {
      window.clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  sendPing() {
    if (!this.connected) return;
    this.send({ type: 'ping', clientSentMs: Date.now() });
  }

  scheduleReconnect() {
    if (this.reconnectTimer) return;
    const delay = Math.min(8000, 600 * Math.pow(1.6, this.reconnectAttempt));
    this.reconnectAttempt += 1;
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  send(payload) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(payload));
      return true;
    }
    return false;
  }

  joinRoom(roomCode, displayName, passcode = '') {
    this.desiredRoom = { roomCode, displayName, passcode };
    if (this.connected) {
      this.send({
        type: 'join_room',
        roomCode,
        displayName,
        passcode,
      });
    } else {
      this.connect();
    }
  }

  leaveRoom() {
    this.desiredRoom = null;
    this.send({ type: 'leave_room' });
  }
}
