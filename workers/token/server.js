// Runs the account service as a normal Node process. The live socket stays
// open in this process, so a VPS has no Cloudflare CPU cap.

import http from "node:http";
import { WebSocketServer } from "ws";
import { randomBytes } from "node:crypto";
import { startRelay } from "./relay.js";

const SOCKET = Symbol("yataiSocket");
const NativeResponse = globalThis.Response;

class End {
  constructor() {
    this.attachment = null;
    this.peer = null;
    this.sink = null;
    this.buffer = [];
  }

  send(data) {
    const text = typeof data === "string" ? data : Buffer.from(data).toString();
    if (this.sink) this.sink(text);
    else this.buffer.push(text);
  }

  attach(sink) {
    this.sink = sink;
    for (const item of this.buffer) sink(item);
    this.buffer = [];
  }

  serializeAttachment(value) {
    this.attachment = value;
  }

  deserializeAttachment() {
    return this.attachment;
  }
}

globalThis.WebSocketPair = class WebSocketPair {
  constructor() {
    const client = new End();
    const server = new End();
    client.peer = server;
    server.peer = client;
    this[0] = client;
    this[1] = server;
  }
};

globalThis.Response = class extends NativeResponse {
  constructor(body, init = {}) {
    if (init.status === 101) {
      super(null, { status: 200 });
      this[SOCKET] = init.webSocket;
      return;
    }
    super(body, init);
  }
};

const { default: worker, ChatSocket } = await import("./src/index.js");

const objects = new Map();
const env = {
  MONGODB_URI: process.env.MONGODB_URI,
  LIVEKIT_API_KEY: process.env.LIVEKIT_API_KEY,
  LIVEKIT_API_SECRET: process.env.LIVEKIT_API_SECRET,
  LIVEKIT_URL: process.env.LIVEKIT_URL,
  SHARED_DB: true,
  // host:port the apps send relay packets to, e.g. 139.84.169.253:3479. The
  // relay listens on RELAY_PORT. Without both the relay stays off and /token
  // gives no relay pass.
  RELAY_PUBLIC: process.env.RELAY_PUBLIC,
  RELAY_SECRET: process.env.RELAY_PORT ? process.env.RELAY_SECRET || randomBytes(32).toString("hex") : undefined,
};

if (process.env.RELAY_PORT && env.RELAY_PUBLIC) {
  const relay = await startRelay({ port: Number(process.env.RELAY_PORT), secret: env.RELAY_SECRET });
  console.log(`relay: listening on udp ${relay.port}, apps are told ${env.RELAY_PUBLIC}`);
}

// Per-address limits for the routes someone would hammer to guess passwords,
// make accounts in bulk, or walk the user list. nginx appends the caller's
// address last in X-Forwarded-For; the process itself only listens on loopback.
const LIMITS = {
  "/login": { max: 20, windowMs: 10 * 60_000 },
  "/register": { max: 10, windowMs: 60 * 60_000 },
  "/people": { max: 60, windowMs: 60_000 },
};
const hits = new Map();

function callerOf(req) {
  const forwarded = String(req.headers["x-forwarded-for"] || "").split(",").map((part) => part.trim()).filter(Boolean);
  return forwarded[forwarded.length - 1] || req.socket.remoteAddress || "unknown";
}

function limited(req) {
  const path = (req.url || "").split("?")[0];
  const rule = req.method === "POST" ? LIMITS[path] : null;
  if (!rule) return false;
  const key = `${path} ${callerOf(req)}`;
  const now = Date.now();
  const recent = (hits.get(key) || []).filter((at) => now - at < rule.windowMs);
  recent.push(now);
  hits.set(key, recent);
  return recent.length > rule.max;
}

setInterval(() => {
  const now = Date.now();
  for (const [key, times] of hits) {
    const path = key.split(" ")[0];
    const windowMs = LIMITS[path]?.windowMs || 0;
    if (!times.some((at) => now - at < windowMs)) hits.delete(key);
  }
}, 5 * 60_000).unref();
env.CHAT = {
  idFromName(name) {
    return String(name).toLowerCase();
  },
  get(name) {
    const key = String(name).toLowerCase();
    let object = objects.get(key);
    if (!object) {
      const sockets = new Set();
      const ctx = {
        acceptWebSocket(socket) {
          sockets.add(socket);
        },
        getWebSockets() {
          return [...sockets];
        },
        drop(socket) {
          sockets.delete(socket);
        },
      };
      object = new ChatSocket(ctx, env);
      object.ctx = ctx;
      objects.set(key, object);
    }
    return object;
  },
};

const runtime = {
  waitUntil(promise) {
    Promise.resolve(promise).catch(() => {});
  },
};

function headersFrom(nodeHeaders) {
  const headers = new Headers();
  for (const [key, value] of Object.entries(nodeHeaders)) {
    if (typeof value === "string") headers.set(key, value);
    else if (Array.isArray(value)) headers.set(key, value.join(", "));
  }
  return headers;
}

async function toRequest(req) {
  const host = req.headers.host || "localhost";
  const url = `https://${host}${req.url}`;
  const headers = headersFrom(req.headers);
  if (req.method === "GET" || req.method === "HEAD" || headers.get("upgrade") === "websocket") {
    return new Request(url, { method: req.method, headers });
  }
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = Buffer.concat(chunks);
  return new Request(url, { method: req.method, headers, body: body.length ? body : undefined });
}

const sockets = new WebSocketServer({ noServer: true });
const server = http.createServer(async (req, res) => {
  try {
    if (limited(req)) {
      res.writeHead(429, { "content-type": "application/json", "retry-after": "60" });
      res.end(JSON.stringify({ error: "Too many tries. Wait a minute and try again." }));
      return;
    }
    const request = await toRequest(req);
    const response = await worker.fetch(request, env, runtime);
    const headers = Object.fromEntries(response.headers);
    res.writeHead(response.status, headers);
    res.end(Buffer.from(await response.arrayBuffer()));
  } catch (err) {
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "The account service is unavailable." }));
    console.error("request failed", err instanceof Error ? err.message : "error");
  }
});

server.on("upgrade", async (req, socket, head) => {
  try {
    const request = await toRequest(req);
    const response = await worker.fetch(request, env, runtime);
    const client = response[SOCKET];
    if (!client) {
      const text = await response.text();
      socket.write(`HTTP/1.1 ${response.status} ${response.statusText || "Error"}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(text)}\r\n\r\n${text}`);
      socket.destroy();
      return;
    }
    sockets.handleUpgrade(req, socket, head, (real) => {
      const held = client.peer;
      held.attach((text) => {
        if (real.readyState === 1) real.send(text);
      });
      const name = (held.deserializeAttachment()?.username || "").toLowerCase();
      const object = objects.get(name);
      real.on("message", (data) => {
        object?.webSocketMessage(held, data.toString()).catch(() => {});
      });
      real.on("close", () => object?.ctx.drop(held));
    });
  } catch (err) {
    console.error("socket failed", err instanceof Error ? err.message : "error");
    socket.destroy();
  }
});

const port = Number(process.env.PORT) || 8787;
server.listen(port, "127.0.0.1", () => {
  console.log(`Yatai account service listening on 127.0.0.1:${port}`);
});
