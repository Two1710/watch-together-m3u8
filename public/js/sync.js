/**
 * WebSocket transport + server clock offset estimation + automatic reconnect.
 */

export class RoomSyncClient {
  constructor(handlers = {}) {
    this.handlers = handlers;
    this.ws = null;
    this.memberId = null;
    this.connected = false;
    this.clockOffsetMs = 0; // serverNowMs - clientNowMs
    this.rttMs = null;
    this.reconnectAttempt = 0;
    this.reconnectTimer = null;
    this.pingTimer = null;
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
      this.handlers.onConnectionChange?.('connected');
      this.sendPing();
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
        if (typeof msg.serverNowMs === 'number') {
          this.clockOffsetMs = msg.serverNowMs - Date.now();
        }
        return;
      }

      if (msg.type === 'pong') {
        const now = Date.now();
        const rtt = Math.max(0, now - msg.clientSentMs);
        const estimatedOffset = msg.serverNowMs + rtt / 2 - now;
        // Exponential moving average to smooth out network jitter
        this.clockOffsetMs =
          this.rttMs === null ? estimatedOffset : this.clockOffsetMs * 0.7 + estimatedOffset * 0.3;
        this.rttMs = Math.round(rtt);
        this.handlers.onClockSample?.({ rttMs: this.rttMs, offsetMs: Math.round(this.clockOffsetMs) });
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

  startPingLoop() {
    this.stopPingLoop();
    this.pingTimer = window.setInterval(() => this.sendPing(), 10000);
  }

  stopPingLoop() {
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
    const delay = Math.min(10000, 1000 * Math.pow(1.6, this.reconnectAttempt));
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
