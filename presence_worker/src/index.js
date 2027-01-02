import { DurableObject } from "cloudflare:workers";
import { countUniqueClients, isOriginAllowed, sanitizeClientId } from "./helpers.js";

const MAX_WS_MESSAGE_BYTES = 256;

function corsHeaders(request, env) {
  const origin = request.headers.get("Origin");
  const headers = {
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Vary": "Origin",
  };
  if (origin && isOriginAllowed(origin, env.ALLOWED_ORIGINS)) {
    headers["Access-Control-Allow-Origin"] = origin;
  }
  return headers;
}

export class PresenceRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.lastBroadcastCount = -1;
    // Keepalive "ping" -> "pong" stays hibernated with zero DO wakeups.
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  _activeCount() {
    return countUniqueClients(this.ctx.getWebSockets(), WebSocket.OPEN, WebSocket.CONNECTING);
  }

  _broadcastCount(force = false) {
    const online = this._activeCount();
    if (!force && online === this.lastBroadcastCount) return online;
    this.lastBroadcastCount = online;
    const payload = JSON.stringify({
      type: "presence",
      online,
      source: "cloudflare",
      ts: Date.now(),
    });
    for (const ws of this.ctx.getWebSockets()) {
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(payload);
        } catch {
          // Closed during broadcast; close/error handler cleans up.
        }
      }
    }
    return online;
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/presence") {
      return Response.json({
        online: this._activeCount(),
        source: "cloudflare",
        ts: Date.now(),
      });
    }

    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Expected WebSocket upgrade", { status: 426 });
    }

    const clientId = sanitizeClientId(url.searchParams.get("client_id")) || crypto.randomUUID();
    const tab = String(url.searchParams.get("tab") || "upcoming").slice(0, 24);

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    this.ctx.acceptWebSocket(server, [clientId]);
    server.serializeAttachment({ clientId, tab, connectedAt: Date.now() });

    const online = this._activeCount();
    try {
      server.send(JSON.stringify({ type: "presence", online, source: "cloudflare", ts: Date.now() }));
    } catch {
      // Ignore send errors on immediate disconnect.
    }
    this._broadcastCount(online !== this.lastBroadcastCount);

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, message) {
    if (typeof message !== "string" || message.length > MAX_WS_MESSAGE_BYTES) {
      return;
    }
    if (message === "ping") {
      ws.send("pong");
      return;
    }
    try {
      const parsed = JSON.parse(message);
      if (parsed && parsed.type === "tab" && typeof parsed.tab === "string") {
        const prev = ws.deserializeAttachment() || {};
        ws.serializeAttachment({ ...prev, tab: parsed.tab.slice(0, 24) });
      }
    } catch {
      // Ignore invalid JSON frames.
    }
  }

  async webSocketClose(ws, code) {
    try {
      const safeCode = code >= 1000 && code <= 4999 && code !== 1005 && code !== 1006 ? code : 1000;
      ws.close(safeCode, "closed");
    } catch {
      // Ignore already-closed sockets.
    }
    this._broadcastCount(false);
  }

  async webSocketError() {
    this._broadcastCount(false);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const headers = corsHeaders(request, env);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers });
    }

    const origin = request.headers.get("Origin");
    if (origin && !isOriginAllowed(origin, env.ALLOWED_ORIGINS)) {
      return Response.json({ error: "Origin not allowed" }, { status: 403, headers });
    }

    if (url.pathname === "/health" || url.pathname === "/") {
      return Response.json({ ok: true, service: "pitchiq-presence" }, { headers });
    }

    if (url.pathname === "/ws" || url.pathname === "/presence") {
      const stub = env.PRESENCE_ROOM.getByName("global-lobby");
      const res = await stub.fetch(request);
      if (res.status === 101) {
        return res;
      }
      const nextHeaders = new Headers(res.headers);
      for (const [k, v] of Object.entries(headers)) {
        nextHeaders.set(k, v);
      }
      return new Response(res.body, { status: res.status, headers: nextHeaders });
    }

    return Response.json({ error: "Not found" }, { status: 404, headers });
  },
};
