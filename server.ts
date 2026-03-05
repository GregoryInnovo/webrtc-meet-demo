import { randomUUID } from "node:crypto";
import { HeadlessMeetController, normalizeGoogleMeetUrl } from "./headlessMeetController";

type Peer = {
  id: string;
  name: string;
};

type ServerEvent =
  | {
      type: "welcome";
      roomId: string;
      clientId: string;
      peers: Peer[];
    }
  | {
      type: "peer-joined";
      peer: Peer;
    }
  | {
      type: "peer-left";
      peerId: string;
    }
  | {
      type: "signal";
      from: string;
      signal: unknown;
    };

type ClientInfo = {
  id: string;
  name: string;
  mode: "ws" | "poll";
  ws: ServerWebSocket<SocketData> | null;
  queue: ServerEvent[];
  lastSeenAt: number;
};

type SocketData = {
  roomId: string;
  name: string;
  clientId: string;
};

type HeadlessLogLevel = "info" | "warn" | "error";

type HeadlessLogEntry = {
  id: number;
  at: string;
  level: HeadlessLogLevel;
  message: string;
};

const rooms = new Map<string, Map<string, ClientInfo>>();
const HEADLESS_LOG_LIMIT = 500;
const headlessLogs: HeadlessLogEntry[] = [];
let headlessLogCursor = 0;
const headlessMeetController = new HeadlessMeetController((level, message) => {
  pushHeadlessLog(level, message);
});

const publicDir = `${import.meta.dir}/public`;

const staticFiles: Record<string, string> = {
  "/": `${publicDir}/index.html`,
  "/index.html": `${publicDir}/index.html`,
  "/styles.css": `${publicDir}/styles.css`,
  "/app.js": `${publicDir}/app.js`
};

const port = Number(process.env.PORT ?? 3000);
const POLLING_CLIENT_MAX_IDLE_MS = 45_000;

export function startServer() {
  return Bun.serve<SocketData>({
    port,
    idleTimeout: 120,
    async fetch(req, serverInstance) {
      const url = new URL(req.url);

      if (url.pathname === "/ws") {
        const roomId = sanitizeRoom(url.searchParams.get("room"));
        if (!roomId) {
          return new Response("Missing room query param.", { status: 400 });
        }

        const name = sanitizeName(url.searchParams.get("name"));
        const clientId = randomUUID();

        const upgraded = serverInstance.upgrade(req, {
          data: { roomId, name, clientId }
        });

        if (upgraded) {
          return;
        }

        return new Response("WebSocket upgrade failed.", { status: 500 });
      }

      if (url.pathname === "/api/join" && req.method === "POST") {
        const body = await safeJsonBody(req);
        const roomId = sanitizeRoom((body as { roomId?: string; room?: string })?.roomId ?? (body as { room?: string })?.room ?? "");
        if (!roomId) {
          return json({ error: "Missing roomId." }, 400);
        }

        const name = sanitizeName((body as { name?: string })?.name ?? "");
        const room = getOrCreateRoom(roomId);

        cleanupStalePollingClients(roomId, room);
        const peers = makePeerList(room);
        const clientId = randomUUID();

        room.set(clientId, {
          id: clientId,
          name,
          mode: "poll",
          ws: null,
          queue: [],
          lastSeenAt: Date.now()
        });

        broadcast(roomId, clientId, {
          type: "peer-joined",
          peer: { id: clientId, name }
        });

        return json({
          roomId,
          clientId,
          peers
        });
      }

      if (url.pathname === "/api/signal" && req.method === "POST") {
        const body = await safeJsonBody(req);
        const roomId = sanitizeRoom((body as { roomId?: string })?.roomId ?? "");
        const from = sanitizeClientId((body as { from?: string })?.from ?? "");
        const target = sanitizeClientId((body as { target?: string })?.target ?? "");
        const signal = (body as { signal?: unknown })?.signal;

        if (!roomId || !from || !target || !signal) {
          return json({ error: "Missing roomId/from/target/signal." }, 400);
        }

        const room = rooms.get(roomId);
        if (!room) {
          return json({ ok: true });
        }

        const sender = room.get(from);
        if (sender) {
          sender.lastSeenAt = Date.now();
        }

        const targetClient = room.get(target);
        if (!targetClient) {
          return json({ ok: true });
        }

        sendToClient(targetClient, {
          type: "signal",
          from,
          signal
        });

        return json({ ok: true });
      }

      if (url.pathname === "/api/poll" && req.method === "GET") {
        const roomId = sanitizeRoom(url.searchParams.get("room") ?? "");
        const clientId = sanitizeClientId(url.searchParams.get("clientId") ?? "");

        if (!roomId || !clientId) {
          return json({ error: "Missing room/clientId." }, 400);
        }

        const room = rooms.get(roomId);
        if (!room) {
          return json({ messages: [] });
        }

        cleanupStalePollingClients(roomId, room);

        const client = room.get(clientId);
        if (!client || client.mode !== "poll") {
          return json({ messages: [] });
        }

        client.lastSeenAt = Date.now();
        const messages = client.queue.splice(0, client.queue.length);
        return json({ messages });
      }

      if (url.pathname === "/api/leave" && req.method === "POST") {
        const body = await safeJsonBody(req);
        const roomId = sanitizeRoom((body as { roomId?: string })?.roomId ?? "");
        const clientId = sanitizeClientId((body as { clientId?: string })?.clientId ?? "");

        if (roomId && clientId) {
          removeClient(roomId, clientId);
        }
        return json({ ok: true });
      }

      if (url.pathname === "/api/headless/state" && req.method === "GET") {
        return json({
          ok: true,
          state: headlessMeetController.getState()
        });
      }

      if (url.pathname === "/api/headless/logs" && req.method === "GET") {
        const after = Number(url.searchParams.get("after") ?? "0");
        const limitRaw = Number(url.searchParams.get("limit") ?? "80");
        const limit = Number.isFinite(limitRaw)
          ? Math.min(Math.max(Math.floor(limitRaw), 1), 200)
          : 80;

        const logs = headlessLogs.filter((entry) => entry.id > (Number.isFinite(after) ? after : 0)).slice(-limit);
        return json({
          ok: true,
          logs,
          cursor: headlessLogCursor
        });
      }

      if (url.pathname === "/api/headless/logs/clear" && req.method === "POST") {
        headlessLogs.splice(0, headlessLogs.length);
        pushHeadlessLog("info", "Headless logs cleared.");
        return json({
          ok: true,
          cursor: headlessLogCursor
        });
      }

      if (url.pathname === "/api/headless/join" && req.method === "POST") {
        const body = await safeJsonBody(req);
        const meetingTarget = String(
          (body as { meetingUrl?: string; meetingCode?: string; code?: string; url?: string })?.meetingUrl ??
            (body as { meetingCode?: string })?.meetingCode ??
            (body as { code?: string })?.code ??
            (body as { url?: string })?.url ??
            ""
        );

        let meetingUrl = "";
        try {
          meetingUrl = normalizeGoogleMeetUrl(meetingTarget);
        } catch (error) {
          pushHeadlessLog("warn", `Rejected headless join request: ${toErrorMessage(error)}`);
          return json(
            {
              ok: false,
              error: toErrorMessage(error)
            },
            400
          );
        }

        const displayName = String((body as { displayName?: string })?.displayName ?? "");
        const headless = toBoolean((body as { headless?: unknown })?.headless, true);
        const stealth = toBoolean((body as { stealth?: unknown })?.stealth, true);
        const channel = String((body as { channel?: string })?.channel ?? "");
        const presentationUrl = String((body as { presentationUrl?: string })?.presentationUrl ?? "");
        pushHeadlessLog(
          "info",
          `Headless join requested for ${meetingUrl} (headless=${headless}, stealth=${stealth}, channel=${channel || "default"}, presentation=${presentationUrl ? "yes" : "no"}, name=${displayName || "none"}).`
        );

        try {
          const state = await headlessMeetController.join({
            meetingUrl,
            displayName,
            headless,
            stealth,
            channel,
            presentationUrl
          });
          pushHeadlessLog("info", "Headless join endpoint completed successfully.");
          return json({ ok: true, state });
        } catch (error) {
          pushHeadlessLog("error", `Headless join endpoint failed: ${toErrorMessage(error)}`);
          return json(
            {
              ok: false,
              error: toErrorMessage(error),
              state: headlessMeetController.getState()
            },
            500
          );
        }
      }

      if (url.pathname === "/api/headless/leave" && req.method === "POST") {
        pushHeadlessLog("info", "Headless leave requested.");
        const state = await headlessMeetController.leave();
        return json({
          ok: true,
          state
        });
      }

      const path = staticFiles[url.pathname];
      if (!path) {
        return new Response("Not found", { status: 404 });
      }

      return new Response(Bun.file(path));
    },
    websocket: {
      open(ws) {
        const { roomId, clientId, name } = ws.data;
        const room = getOrCreateRoom(roomId);
        cleanupStalePollingClients(roomId, room);

        const peers = makePeerList(room);

        const client: ClientInfo = {
          id: clientId,
          name,
          mode: "ws",
          ws,
          queue: [],
          lastSeenAt: Date.now()
        };
        room.set(clientId, client);

        sendToClient(client, { type: "welcome", roomId, clientId, peers });

        broadcast(roomId, clientId, {
          type: "peer-joined",
          peer: { id: clientId, name }
        });
      },
      message(ws, rawMessage) {
        const room = rooms.get(ws.data.roomId);
        if (!room) {
          return;
        }

        const sender = room.get(ws.data.clientId);
        if (sender) {
          sender.lastSeenAt = Date.now();
        }

        const text =
          typeof rawMessage === "string"
            ? rawMessage
            : Buffer.from(rawMessage).toString("utf8");

        let message: { type?: string; target?: string; signal?: unknown };
        try {
          message = JSON.parse(text);
        } catch {
          return;
        }

        if (message.type !== "signal" || !message.target || !message.signal) {
          return;
        }

        const targetClient = room.get(message.target);
        if (!targetClient) {
          return;
        }

        sendToClient(targetClient, {
          type: "signal",
          from: ws.data.clientId,
          signal: message.signal
        });
      },
      close(ws) {
        removeClient(ws.data.roomId, ws.data.clientId);
      }
    }
  });
}

if (import.meta.main) {
  const server = startServer();
  console.log(`WebRTC Meet demo running on http://localhost:${server.port}`);
}

function getOrCreateRoom(roomId: string) {
  let room = rooms.get(roomId);
  if (!room) {
    room = new Map<string, ClientInfo>();
    rooms.set(roomId, room);
  }
  return room;
}

function broadcast(roomId: string, senderClientId: string, payload: object) {
  const room = rooms.get(roomId);
  if (!room) {
    return;
  }

  for (const client of room.values()) {
    if (client.id === senderClientId) {
      continue;
    }
    sendToClient(client, payload as ServerEvent);
  }
}

function makePeerList(room: Map<string, ClientInfo>) {
  return [...room.values()].map((client) => ({
    id: client.id,
    name: client.name
  }));
}

function sendToClient(client: ClientInfo, payload: ServerEvent) {
  if (client.mode === "ws" && client.ws) {
    client.ws.send(JSON.stringify(payload));
    return;
  }

  client.queue.push(payload);
  if (client.queue.length > 100) {
    client.queue.splice(0, client.queue.length - 100);
  }
}

function removeClient(roomId: string, clientId: string) {
  const room = rooms.get(roomId);
  if (!room) {
    return;
  }

  const removed = room.delete(clientId);
  if (!removed) {
    return;
  }

  if (room.size === 0) {
    rooms.delete(roomId);
    return;
  }

  broadcast(roomId, clientId, {
    type: "peer-left",
    peerId: clientId
  });
}

function cleanupStalePollingClients(roomId: string, room: Map<string, ClientInfo>) {
  const now = Date.now();
  for (const client of room.values()) {
    if (client.mode !== "poll") {
      continue;
    }

    if (now - client.lastSeenAt > POLLING_CLIENT_MAX_IDLE_MS) {
      removeClient(roomId, client.id);
    }
  }
}

async function safeJsonBody(req: Request) {
  try {
    return await req.json();
  } catch {
    return {};
  }
}

function json(data: unknown, status = 200) {
  return Response.json(data, {
    status,
    headers: {
      "cache-control": "no-store"
    }
  });
}

function sanitizeRoom(value: string | null) {
  if (!value) {
    return "";
  }
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-_]/g, "")
    .slice(0, 32);
}

function sanitizeName(value: string | null) {
  const cleaned = (value ?? "")
    .trim()
    .replace(/[^a-zA-Z0-9 _-]/g, "")
    .slice(0, 24);

  return cleaned || `Guest-${Math.floor(Math.random() * 900 + 100)}`;
}

function sanitizeClientId(value: string | null) {
  return (value ?? "").trim().replace(/[^a-zA-Z0-9-]/g, "").slice(0, 64);
}

function toBoolean(value: unknown, fallback: boolean) {
  if (typeof value === "boolean") {
    return value;
  }
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "true" || normalized === "1") {
      return true;
    }
    if (normalized === "false" || normalized === "0") {
      return false;
    }
  }
  return fallback;
}

function toErrorMessage(error: unknown) {
  if (error instanceof Error && error.message) {
    return error.message;
  }
  return String(error ?? "Unknown error");
}

function pushHeadlessLog(level: HeadlessLogLevel, message: string) {
  const entry: HeadlessLogEntry = {
    id: ++headlessLogCursor,
    at: new Date().toISOString(),
    level,
    message
  };
  headlessLogs.push(entry);
  if (headlessLogs.length > HEADLESS_LOG_LIMIT) {
    headlessLogs.splice(0, headlessLogs.length - HEADLESS_LOG_LIMIT);
  }

  const method = level === "error" ? "error" : level === "warn" ? "warn" : "log";
  console[method](`[headless:${level}] ${entry.at} ${entry.message}`);
}
