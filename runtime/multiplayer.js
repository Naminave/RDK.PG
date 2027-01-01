/**
 * Multiplayer / Live Collaboration Transport Interface for RDK.PG
 * - 100% static / GitHub Pages compatible (client-side only; zero backend required in this repo).
 * - Ready to plug in WebRTC P2P (Trystero / PeerJS), CRDT sync (Yjs), or external WebSocket rooms.
 * - Currently operates in 'offline' mode until a transport provider is explicitly connected.
 */

export const MULTIPLAYER_TRANSPORTS = [
  { id: 'offline', label: 'Offline (local)', requiresExternal: false },
  { id: 'webrtc-trystero', label: 'WebRTC P2P (Trystero)', requiresExternal: true, packageHint: 'https://esm.sh/trystero' },
  { id: 'webrtc-peerjs', label: 'WebRTC P2P (PeerJS)', requiresExternal: true, packageHint: 'https://esm.sh/peerjs' },
  { id: 'yjs-webrtc', label: 'CRDT Co-Edit (Yjs + y-webrtc)', requiresExternal: true, packageHint: 'https://esm.sh/yjs' },
  { id: 'websocket-ext', label: 'External WebSocket Server', requiresExternal: true, packageHint: 'wss://...' },
];

export class MultiplayerBridge {
  constructor() {
    this.status = 'offline'; // 'offline' | 'connecting' | 'connected' | 'error'
    this.transport = 'offline';
    this.roomId = '';
    this.peers = new Map();
    this.adapter = null;
    this.listeners = new Set();
  }

  onEvent(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  _emit(type, payload = {}) {
    for (const fn of this.listeners) {
      try { fn({ type, status: this.status, transport: this.transport, roomId: this.roomId, ...payload }); } catch { /* ignore */ }
    }
  }

  getState() {
    return {
      status: this.status,
      transport: this.transport,
      roomId: this.roomId,
      peerCount: this.peers.size,
      availableTransports: MULTIPLAYER_TRANSPORTS,
    };
  }

  /**
   * Connects using a pluggable transport adapter object:
   *   { id, connect({ roomId, onPeerJoin, onPeerLeave, onMessage }), send(msg), disconnect() }
   * Designed so future external modules or CDN imports attach cleanly without touching UI/engine code.
   */
  async connect(roomId, adapter) {
    if (!adapter || typeof adapter.connect !== 'function') {
      throw new Error('Multiplayer transport adapter not configured yet. See Workflow/RDK.PG/MULTIPLAYER_AND_EDITOR.md.');
    }
    await this.disconnect();
    this.roomId = String(roomId || '').trim();
    this.transport = adapter.id || 'custom';
    this.adapter = adapter;
    this.status = 'connecting';
    this._emit('state');
    try {
      await adapter.connect({
        roomId: this.roomId,
        onPeerJoin: (peerId, meta = {}) => {
          this.peers.set(peerId, meta);
          this._emit('peer-join', { peerId, meta });
        },
        onPeerLeave: (peerId) => {
          this.peers.delete(peerId);
          this._emit('peer-leave', { peerId });
        },
        onMessage: (peerId, message) => {
          this._emit('message', { peerId, message });
        },
      });
      this.status = 'connected';
      this._emit('state');
    } catch (err) {
      this.status = 'error';
      this._emit('error', { error: err?.message || String(err) });
      throw err;
    }
  }

  broadcast(message) {
    if (this.status !== 'connected' || !this.adapter?.send) return false;
    this.adapter.send(message);
    return true;
  }

  async disconnect() {
    if (this.adapter?.disconnect) {
      try { await this.adapter.disconnect(); } catch { /* ignore */ }
    }
    this.adapter = null;
    this.peers.clear();
    this.roomId = '';
    this.transport = 'offline';
    this.status = 'offline';
    this._emit('state');
  }
}
