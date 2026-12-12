// UDP relay for the direct picture when the two apps cannot reach each other.
//
// Both apps register from the same UDP socket their QUIC connection uses.
// After that the relay copies packets between the sharer and the watcher of
// one room. QUIC runs end to end through it: the relay sees encrypted packets
// and cannot read or change the picture, because the watcher pins the
// sharer's certificate.
//
// Register: "YRLY" 0x01 role ticket   (role is "h" for the sharer, "w" for the watcher)
// Answer:   "YRLY" 0x02
// The ticket comes from /token and is checked here with the same secret.

import dgram from "node:dgram";
import { createHmac, timingSafeEqual } from "node:crypto";

const MAGIC = Buffer.from("YRLY");
const BIND = 1;
const BOUND = 2;
const IDLE_MS = 60_000;
const MAX_PACKET = 1500;

export function ticketBody(room, identity, exp) {
  return `v1.${room}.${identity}.${exp}`;
}

export function signTicket(secret, room, identity, exp) {
  const body = ticketBody(room, identity, exp);
  const mac = createHmac("sha256", secret).update(body).digest("base64url");
  return `${body}.${mac}`;
}

/** Returns { room, identity } for a valid, unexpired ticket, otherwise null. */
export function checkTicket(secret, ticket, nowSeconds = Math.floor(Date.now() / 1000)) {
  const parts = String(ticket).split(".");
  if (parts.length !== 5 || parts[0] !== "v1") return null;
  const [, room, identity, expText, mac] = parts;
  const exp = Number(expText);
  if (!Number.isInteger(exp) || exp < nowSeconds) return null;
  const expected = createHmac("sha256", secret).update(ticketBody(room, identity, exp)).digest();
  let given;
  try {
    given = Buffer.from(mac, "base64url");
  } catch {
    return null;
  }
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  return { room, identity };
}

export function startRelay({ port, secret, host = "0.0.0.0", log = console.log }) {
  const socket = dgram.createSocket({ type: "udp4", recvBufferSize: 4 << 20, sendBufferSize: 4 << 20 });
  // "address:port" -> { room, identity, role, address, port, seen }
  const peers = new Map();
  // room -> Map("identity/role" -> "address:port")
  const rooms = new Map();
  let forwarded = 0;
  let packets = 0;

  function forget(key) {
    const peer = peers.get(key);
    if (!peer) return;
    peers.delete(key);
    const room = rooms.get(peer.room);
    if (!room) return;
    const slot = `${peer.identity}/${peer.role}`;
    if (room.get(slot) === key) room.delete(slot);
    if (room.size === 0) rooms.delete(peer.room);
  }

  function partner(peer) {
    const room = rooms.get(peer.room);
    if (!room) return null;
    const wanted = peer.role === "h" ? "w" : "h";
    for (const [slot, key] of room) {
      const [identity, role] = slot.split("/");
      if (role === wanted && identity !== peer.identity) return peers.get(key) ?? null;
    }
    return null;
  }

  socket.on("message", (message, from) => {
    const key = `${from.address}:${from.port}`;
    if (message.length >= 5 && message.subarray(0, 4).equals(MAGIC)) {
      if (message[4] !== BIND || message.length < 7) return;
      const role = String.fromCharCode(message[5]);
      if (role !== "h" && role !== "w") return;
      const pass = checkTicket(secret, message.subarray(6).toString("utf8"));
      if (!pass) return;
      const slot = `${pass.identity}/${role}`;
      let room = rooms.get(pass.room);
      if (!room) {
        room = new Map();
        rooms.set(pass.room, room);
      }
      const previous = room.get(slot);
      if (previous && previous !== key) forget(previous);
      const known = peers.get(key);
      if (known && (known.room !== pass.room || known.identity !== pass.identity || known.role !== role)) forget(key);
      if (!peers.has(key)) log(`relay: ${pass.identity} ${role === "h" ? "sharing" : "watching"} in ${pass.room}`);
      room = rooms.get(pass.room) ?? new Map();
      rooms.set(pass.room, room);
      room.set(slot, key);
      peers.set(key, { ...pass, role, address: from.address, port: from.port, seen: Date.now() });
      socket.send(Buffer.concat([MAGIC, Buffer.from([BOUND])]), from.port, from.address);
      return;
    }
    const peer = peers.get(key);
    if (!peer || message.length > MAX_PACKET) return;
    peer.seen = Date.now();
    const other = partner(peer);
    if (!other) return;
    forwarded += message.length;
    packets += 1;
    socket.send(message, other.port, other.address);
  });

  const sweep = setInterval(() => {
    const cutoff = Date.now() - IDLE_MS;
    for (const [key, peer] of peers) if (peer.seen < cutoff) forget(key);
  }, 10_000);
  sweep.unref();
  const report = setInterval(() => {
    if (packets === 0) return;
    log(`relay: ${(forwarded / 1e6).toFixed(1)} MB in ${packets} packets in the last minute, ${peers.size} apps bound`);
    forwarded = 0;
    packets = 0;
  }, 60_000);
  report.unref();

  return new Promise((resolve, reject) => {
    socket.once("error", reject);
    socket.bind(port, host, () => {
      socket.off("error", reject);
      socket.on("error", (err) => log(`relay: ${err.message}`));
      resolve({
        port: socket.address().port,
        close() {
          clearInterval(sweep);
          clearInterval(report);
          socket.close();
        },
      });
    });
  });
}
