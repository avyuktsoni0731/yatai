// node --test
import test from "node:test";
import assert from "node:assert/strict";
import dgram from "node:dgram";
import { once } from "node:events";
import { checkTicket, signTicket, startRelay } from "./relay.js";

const SECRET = "test-secret";
const ROOM = "yatai-alice-bob";
const LATER = Math.floor(Date.now() / 1000) + 3600;

function bind(role, ticket) {
  return Buffer.concat([Buffer.from("YRLY"), Buffer.from([1]), Buffer.from(role), Buffer.from(ticket)]);
}

async function client() {
  const socket = dgram.createSocket("udp4");
  socket.bind(0, "127.0.0.1");
  await once(socket, "listening");
  return socket;
}

function next(socket, ms = 500) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      socket.off("message", onMessage);
      resolve(null);
    }, ms);
    function onMessage(message) {
      clearTimeout(timer);
      resolve(message);
    }
    socket.once("message", onMessage);
  });
}

test("a ticket checks only with its secret, room, name and time", () => {
  const ticket = signTicket(SECRET, ROOM, "alice", LATER);
  assert.deepEqual(checkTicket(SECRET, ticket), { room: ROOM, identity: "alice" });
  assert.equal(checkTicket("other", ticket), null);
  assert.equal(checkTicket(SECRET, ticket.replace("alice", "mallory")), null);
  assert.equal(checkTicket(SECRET, signTicket(SECRET, ROOM, "alice", 10)), null);
  assert.equal(checkTicket(SECRET, "junk"), null);
});

test("the account service signs tickets the relay accepts", async () => {
  // The same steps as relayPass in src/index.js, which runs on Web Crypto.
  const body = `v1.${ROOM}.alice.${LATER}`;
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
  const mac = btoa(String.fromCharCode(...signature)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  assert.deepEqual(checkTicket(SECRET, `${body}.${mac}`), { room: ROOM, identity: "alice" });
});

test("the relay pairs a sharer with the other person's watcher and copies both ways", async () => {
  const relay = await startRelay({ port: 0, host: "127.0.0.1", secret: SECRET, log: () => {} });
  const sharer = await client();
  const watcher = await client();
  const stranger = await client();
  try {
    sharer.send(bind("h", signTicket(SECRET, ROOM, "alice", LATER)), relay.port, "127.0.0.1");
    assert.deepEqual(await next(sharer), Buffer.from([0x59, 0x52, 0x4c, 0x59, 2]));
    watcher.send(bind("w", signTicket(SECRET, ROOM, "bob", LATER)), relay.port, "127.0.0.1");
    assert.ok(await next(watcher));

    watcher.send(Buffer.from("hello sharer"), relay.port, "127.0.0.1");
    assert.equal((await next(sharer)).toString(), "hello sharer");
    sharer.send(Buffer.from("picture"), relay.port, "127.0.0.1");
    assert.equal((await next(watcher)).toString(), "picture");

    // No ticket: nothing is forwarded, and no answer.
    stranger.send(Buffer.from("let me in"), relay.port, "127.0.0.1");
    assert.equal(await next(sharer, 200), null);
    stranger.send(bind("w", signTicket("wrong", ROOM, "eve", LATER)), relay.port, "127.0.0.1");
    assert.equal(await next(stranger, 200), null);
  } finally {
    sharer.close();
    watcher.close();
    stranger.close();
    relay.close();
  }
});

test("one person's own sharer and watcher are not paired with each other", async () => {
  const relay = await startRelay({ port: 0, host: "127.0.0.1", secret: SECRET, log: () => {} });
  const sharer = await client();
  const ownWatcher = await client();
  try {
    sharer.send(bind("h", signTicket(SECRET, ROOM, "alice", LATER)), relay.port, "127.0.0.1");
    await next(sharer);
    ownWatcher.send(bind("w", signTicket(SECRET, ROOM, "alice", LATER)), relay.port, "127.0.0.1");
    await next(ownWatcher);
    ownWatcher.send(Buffer.from("loop"), relay.port, "127.0.0.1");
    assert.equal(await next(sharer, 200), null);
  } finally {
    sharer.close();
    ownWatcher.close();
    relay.close();
  }
});
