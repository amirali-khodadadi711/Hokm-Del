
import { DurableObject } from "cloudflare:workers";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type"
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...corsHeaders,
      "Content-Type": "application/json"
    }
  });
}

function makeCode() {
  return Math.random().toString(36).substring(2, 8).toUpperCase();
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders });
    }

    if (path === "/health") {
      return json({ status: "ok", server: "Hokm-Del" });
    }

    if (!env.HOKM_ROOM) {
      return json({
        error: "Durable Object binding is not configured",
        requiredBinding: "HOKM_ROOM",
        requiredClass: "HokmRoom"
      }, 503);
    }

    if (path === "/api/rooms/create" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const code = makeCode();
      const id = env.HOKM_ROOM.idFromName(code);
      const stub = env.HOKM_ROOM.get(id);

      return stub.fetch("https://room/create", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          code,
          name: body.name || "بازیکن ۱"
        })
      });
    }

    if (path === "/api/rooms/join" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const code = String(body.code || "").trim().toUpperCase();

      if (!code) return json({ error: "Room code is required" }, 400);

      const id = env.HOKM_ROOM.idFromName(code);
      const stub = env.HOKM_ROOM.get(id);

      return stub.fetch("https://room/join", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          code,
          name: body.name || "بازیکن"
        })
      });
    }

    if (path.startsWith("/api/rooms/")) {
      const code = path.split("/").pop().toUpperCase();
      const id = env.HOKM_ROOM.idFromName(code);
      return env.HOKM_ROOM.get(id).fetch("https://room/info");
    }

    if (path === "/ws") {
      const code = url.searchParams.get("code");
      const playerId = url.searchParams.get("playerId");

      if (!code || !playerId) {
        return json({ error: "Missing room code or player ID" }, 400);
      }

      const id = env.HOKM_ROOM.idFromName(code.toUpperCase());
      const target = new URL("https://room/ws");
      target.searchParams.set("playerId", playerId);

      return env.HOKM_ROOM.get(id).fetch(
        new Request(target, request)
      );
    }

    return json({ error: "Not found" }, 404);
  }
};

export class HokmRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    this.env = env;
  }

  async fetch(request) {
    const url = new URL(request.url);

    if (url.pathname === "/create" && request.method === "POST") {
      const body = await request.json();
      const existing = await this.ctx.storage.get("room");

      if (existing) {
        return json({ error: "Room already exists" }, 409);
      }

      const player = {
        id: crypto.randomUUID(),
        name: body.name,
        host: true
      };

      const room = {
        code: body.code,
        players: [player],
        createdAt: Date.now()
      };

      await this.ctx.storage.put("room", room);

      return json({
        success: true,
        code: room.code,
        playerId: player.id,
        players: room.players
      });
    }

    if (url.pathname === "/join" && request.method === "POST") {
      const body = await request.json();
      const room = await this.ctx.storage.get("room");

      if (!room) return json({ error: "Room not found" }, 404);

      if (room.players.length >= 4) {
        return json({ error: "Room is full" }, 409);
      }

      const player = {
        id: crypto.randomUUID(),
        name: body.name,
        host: false
      };

      room.players.push(player);
      await this.ctx.storage.put("room", room);

      this.broadcast({
        type: "players",
        players: room.players
      });

      return json({
        success: true,
        code: room.code,
        playerId: player.id,
        players: room.players
      });
    }

    if (url.pathname === "/info") {
      const room = await this.ctx.storage.get("room");

      if (!room) return json({ error: "Room not found" }, 404);

      return json({
        success: true,
        code: room.code,
        players: room.players,
        count: room.players.length,
        full: room.players.length === 4
      });
    }

    if (url.pathname === "/ws") {
      const room = await this.ctx.storage.get("room");
      const playerId = url.searchParams.get("playerId");

      if (!room || !room.players.some(p => p.id === playerId)) {
        return json({ error: "Player or room not found" }, 404);
      }

      const pair = new WebSocketPair();
      const client = pair[0];
      const server = pair[1];

      this.ctx.acceptWebSocket(server);
      server.serializeAttachment({ playerId });

      server.send(JSON.stringify({
        type: "connected",
        players: room.players
      }));

      return new Response(null, {
        status: 101,
        webSocket: client
      });
    }

    return json({ error: "Not found" }, 404);
  }

  broadcast(message) {
    const data = JSON.stringify(message);

    for (const socket of this.ctx.getWebSockets()) {
      try {
        socket.send(data);
      } catch (_) {}
    }
  }

  async webSocketMessage(socket, message) {
    let data;

    try {
      data = JSON.parse(message);
    } catch (_) {
      return;
    }

    this.broadcast({
      ...data,
      sender: socket.deserializeAttachment()?.playerId || null
    });
  }

  async webSocketClose(socket) {
    const attachment = socket.deserializeAttachment();
    if (!attachment) return;

    const room = await this.ctx.storage.get("room");
    if (!room) return;

    room.players = room.players.filter(
      p => p.id !== attachment.playerId
    );

    if (room.players.length === 0) {
      await this.ctx.storage.delete("room");
    } else {
      await this.ctx.storage.put("room", room);
      this.broadcast({
        type: "players",
        players: room.players
      });
    }
  }

  async webSocketError(socket) {
    await this.webSocketClose(socket);
  }
} 
