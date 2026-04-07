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
    }
  | {
      type: "chat";
      from: string;
      name: string;
      text: string;
      sentAt: number;
    };

type ClientInfo = {
  id: string;
  name: string;
  mode: "ws" | "poll";
  ws: WebSocket | null;
  queue: ServerEvent[];
  lastSeenAt: number;
};

type Env = {
  ROOMS: DurableObjectNamespace<RoomDurableObject>;
  ASSETS: Fetcher;
};

const POLLING_CLIENT_MAX_IDLE_MS = 45_000;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/ws") {
      const roomId = sanitizeRoom(url.searchParams.get("room"));
      if (!roomId) {
        return new Response("Missing room query param.", { status: 400 });
      }

      const name = sanitizeName(url.searchParams.get("name"));
      const targetUrl = new URL("https://room.internal/ws");
      targetUrl.searchParams.set("room", roomId);
      targetUrl.searchParams.set("name", name);

      return getRoomStub(env, roomId).fetch(new Request(targetUrl.toString(), request));
    }

    if (url.pathname === "/api/join" && request.method === "POST") {
      const body = await safeJsonBody(request);
      const roomId = sanitizeRoom((body.roomId as string | undefined) ?? (body.room as string | undefined) ?? "");
      if (!roomId) {
        return json({ error: "Missing roomId." }, 400);
      }

      const name = sanitizeName((body.name as string | undefined) ?? "");
      return getRoomStub(env, roomId).fetch("https://room.internal/api/join?room=" + encodeURIComponent(roomId), {
        method: "POST",
        headers: jsonHeaders(),
        body: JSON.stringify({ name })
      });
    }

    if (url.pathname === "/api/signal" && request.method === "POST") {
      const body = await safeJsonBody(request);
      const roomId = sanitizeRoom((body.roomId as string | undefined) ?? "");
      const from = sanitizeClientId((body.from as string | undefined) ?? "");
      const target = sanitizeClientId((body.target as string | undefined) ?? "");
      const signal = body.signal;

      if (!roomId || !from || !target || typeof signal === "undefined") {
        return json({ error: "Missing roomId/from/target/signal." }, 400);
      }

      return getRoomStub(env, roomId).fetch("https://room.internal/api/signal?room=" + encodeURIComponent(roomId), {
        method: "POST",
        headers: jsonHeaders(),
        body: JSON.stringify({ from, target, signal })
      });
    }

    if (url.pathname === "/api/chat" && request.method === "POST") {
      const body = await safeJsonBody(request);
      const roomId = sanitizeRoom((body.roomId as string | undefined) ?? "");
      const from = sanitizeClientId((body.from as string | undefined) ?? "");
      const text = sanitizeChatText((body.text as string | undefined) ?? "");

      if (!roomId || !from || !text) {
        return json({ error: "Missing roomId/from/text." }, 400);
      }

      return getRoomStub(env, roomId).fetch("https://room.internal/api/chat?room=" + encodeURIComponent(roomId), {
        method: "POST",
        headers: jsonHeaders(),
        body: JSON.stringify({ from, text })
      });
    }

    if (url.pathname === "/api/poll" && request.method === "GET") {
      const roomId = sanitizeRoom(url.searchParams.get("room") ?? "");
      const clientId = sanitizeClientId(url.searchParams.get("clientId") ?? "");

      if (!roomId || !clientId) {
        return json({ error: "Missing room/clientId." }, 400);
      }

      const targetUrl =
        "https://room.internal/api/poll?room=" +
        encodeURIComponent(roomId) +
        "&clientId=" +
        encodeURIComponent(clientId);

      return getRoomStub(env, roomId).fetch(targetUrl, { method: "GET" });
    }

    if (url.pathname === "/api/leave" && request.method === "POST") {
      const body = await safeJsonBody(request);
      const roomId = sanitizeRoom((body.roomId as string | undefined) ?? "");
      const clientId = sanitizeClientId((body.clientId as string | undefined) ?? "");

      if (!roomId || !clientId) {
        return json({ ok: true });
      }

      return getRoomStub(env, roomId).fetch("https://room.internal/api/leave?room=" + encodeURIComponent(roomId), {
        method: "POST",
        headers: jsonHeaders(),
        body: JSON.stringify({ clientId })
      });
    }

    return env.ASSETS.fetch(request);
  }
};

export class RoomDurableObject {
  constructor(
    readonly state: DurableObjectState,
    readonly env: Env
  ) {}

  private clients = new Map<string, ClientInfo>();
  private roomId = "";

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const roomId = this.resolveRoomId(url);

    if (!roomId) {
      return json({ error: "Missing room." }, 400);
    }

    if (url.pathname === "/ws") {
      return this.handleWebSocket(request, roomId, url);
    }

    if (url.pathname === "/api/join" && request.method === "POST") {
      return this.handleJoin(request, roomId);
    }

    if (url.pathname === "/api/signal" && request.method === "POST") {
      return this.handleSignal(request);
    }

    if (url.pathname === "/api/chat" && request.method === "POST") {
      return this.handleChat(request);
    }

    if (url.pathname === "/api/poll" && request.method === "GET") {
      return this.handlePoll(url);
    }

    if (url.pathname === "/api/leave" && request.method === "POST") {
      return this.handleLeave(request);
    }

    return new Response("Not found", { status: 404 });
  }

  private resolveRoomId(url: URL) {
    const fromQuery = sanitizeRoom(url.searchParams.get("room"));
    if (fromQuery) {
      this.roomId = fromQuery;
      return fromQuery;
    }
    return this.roomId;
  }

  private handleWebSocket(request: Request, roomId: string, url: URL) {
    const upgrade = request.headers.get("Upgrade");
    if (!upgrade || upgrade.toLowerCase() !== "websocket") {
      return new Response("Expected websocket upgrade.", { status: 426 });
    }

    this.cleanupStalePollingClients();

    const name = sanitizeName(url.searchParams.get("name"));
    const clientId = crypto.randomUUID();
    const peers = this.makePeerList();

    const pair = new WebSocketPair();
    const clientSocket = pair[0];
    const serverSocket = pair[1];
    serverSocket.accept();

    const client: ClientInfo = {
      id: clientId,
      name,
      mode: "ws",
      ws: serverSocket,
      queue: [],
      lastSeenAt: Date.now()
    };
    this.clients.set(clientId, client);

    this.sendToClient(client, {
      type: "welcome",
      roomId,
      clientId,
      peers
    });

    this.broadcast(clientId, {
      type: "peer-joined",
      peer: { id: clientId, name }
    });

    serverSocket.addEventListener("message", (event: MessageEvent) => {
      void this.handleSocketMessage(clientId, event.data);
    });

    const closeClient = () => {
      this.removeClient(clientId);
    };

    serverSocket.addEventListener("close", closeClient);
    serverSocket.addEventListener("error", closeClient);

    return new Response(null, {
      status: 101,
      webSocket: clientSocket
    });
  }

  private async handleJoin(request: Request, roomId: string) {
    const body = await safeJsonBody(request);
    const name = sanitizeName((body.name as string | undefined) ?? "");

    this.cleanupStalePollingClients();

    const peers = this.makePeerList();
    const clientId = crypto.randomUUID();

    this.clients.set(clientId, {
      id: clientId,
      name,
      mode: "poll",
      ws: null,
      queue: [],
      lastSeenAt: Date.now()
    });

    this.broadcast(clientId, {
      type: "peer-joined",
      peer: { id: clientId, name }
    });

    return json({ roomId, clientId, peers });
  }

  private async handleSignal(request: Request) {
    const body = await safeJsonBody(request);
    const from = sanitizeClientId((body.from as string | undefined) ?? "");
    const target = sanitizeClientId((body.target as string | undefined) ?? "");
    const signal = body.signal;

    if (!from || !target || typeof signal === "undefined") {
      return json({ error: "Missing from/target/signal." }, 400);
    }

    const sender = this.clients.get(from);
    if (sender) {
      sender.lastSeenAt = Date.now();
    }

    const targetClient = this.clients.get(target);
    if (!targetClient) {
      return json({ ok: true });
    }

    this.sendToClient(targetClient, {
      type: "signal",
      from,
      signal
    });

    return json({ ok: true });
  }

  private async handleChat(request: Request) {
    const body = await safeJsonBody(request);
    const from = sanitizeClientId((body.from as string | undefined) ?? "");
    const text = sanitizeChatText((body.text as string | undefined) ?? "");

    if (!from || !text) {
      return json({ error: "Missing from/text." }, 400);
    }

    const sender = this.clients.get(from);
    if (!sender) {
      return json({ ok: true });
    }

    sender.lastSeenAt = Date.now();

    this.broadcast(from, {
      type: "chat",
      from,
      name: sender.name,
      text,
      sentAt: Date.now()
    });

    return json({ ok: true });
  }

  private handlePoll(url: URL) {
    const clientId = sanitizeClientId(url.searchParams.get("clientId") ?? "");

    if (!clientId) {
      return json({ error: "Missing clientId." }, 400);
    }

    this.cleanupStalePollingClients();

    const client = this.clients.get(clientId);
    if (!client || client.mode !== "poll") {
      return json({ messages: [] });
    }

    client.lastSeenAt = Date.now();
    const messages = client.queue.splice(0, client.queue.length);
    return json({ messages });
  }

  private async handleLeave(request: Request) {
    const body = await safeJsonBody(request);
    const clientId = sanitizeClientId((body.clientId as string | undefined) ?? "");

    if (clientId) {
      this.removeClient(clientId);
    }

    return json({ ok: true });
  }

  private async handleSocketMessage(senderId: string, rawMessage: unknown) {
    const sender = this.clients.get(senderId);
    if (!sender) {
      return;
    }

    sender.lastSeenAt = Date.now();

    const text = rawMessageToText(rawMessage);
    if (!text) {
      return;
    }

    let message: {
      type?: string;
      target?: string;
      signal?: unknown;
      text?: string;
    };

    try {
      message = JSON.parse(text);
    } catch {
      return;
    }

    if (message.type === "signal" && message.target && typeof message.signal !== "undefined") {
      const targetId = sanitizeClientId(message.target);
      if (!targetId) {
        return;
      }

      const targetClient = this.clients.get(targetId);
      if (!targetClient) {
        return;
      }

      this.sendToClient(targetClient, {
        type: "signal",
        from: senderId,
        signal: message.signal
      });
      return;
    }

    if (message.type !== "chat") {
      return;
    }

    const chatText = sanitizeChatText(message.text ?? "");
    if (!chatText) {
      return;
    }

    this.broadcast(senderId, {
      type: "chat",
      from: senderId,
      name: sender.name,
      text: chatText,
      sentAt: Date.now()
    });
  }

  private makePeerList() {
    return [...this.clients.values()].map((client) => ({
      id: client.id,
      name: client.name
    }));
  }

  private broadcast(senderClientId: string, payload: ServerEvent) {
    for (const client of this.clients.values()) {
      if (client.id === senderClientId) {
        continue;
      }
      this.sendToClient(client, payload);
    }
  }

  private sendToClient(client: ClientInfo, payload: ServerEvent) {
    if (client.mode === "ws" && client.ws) {
      try {
        client.ws.send(JSON.stringify(payload));
      } catch {
        this.removeClient(client.id);
      }
      return;
    }

    client.queue.push(payload);
    if (client.queue.length > 100) {
      client.queue.splice(0, client.queue.length - 100);
    }
  }

  private removeClient(clientId: string) {
    const removed = this.clients.delete(clientId);
    if (!removed) {
      return;
    }

    if (this.clients.size === 0) {
      return;
    }

    this.broadcast(clientId, {
      type: "peer-left",
      peerId: clientId
    });
  }

  private cleanupStalePollingClients() {
    const now = Date.now();

    for (const client of this.clients.values()) {
      if (client.mode !== "poll") {
        continue;
      }

      if (now - client.lastSeenAt > POLLING_CLIENT_MAX_IDLE_MS) {
        this.removeClient(client.id);
      }
    }
  }
}

function getRoomStub(env: Env, roomId: string) {
  const roomObjectId = env.ROOMS.idFromName(roomId);
  return env.ROOMS.get(roomObjectId);
}

async function safeJsonBody(request: Request): Promise<Record<string, unknown>> {
  try {
    return (await request.json()) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function rawMessageToText(raw: unknown) {
  if (typeof raw === "string") {
    return raw;
  }

  if (raw instanceof ArrayBuffer) {
    return new TextDecoder().decode(raw);
  }

  if (ArrayBuffer.isView(raw)) {
    const bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
    return new TextDecoder().decode(bytes);
  }

  return "";
}

function jsonHeaders() {
  return {
    "content-type": "application/json"
  };
}

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "cache-control": "no-store",
      "content-type": "application/json"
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
  return (value ?? "")
    .trim()
    .replace(/[^a-zA-Z0-9-]/g, "")
    .slice(0, 64);
}

function sanitizeChatText(value: string | null | undefined) {
  return (value ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 500);
}
