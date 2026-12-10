const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const http = require("node:http");
const test = require("node:test");
const express = require("express");
const { Server } = require("socket.io");
const { io: connectClient } = require("socket.io-client");

const { hashSessionToken } = require("../server/auth/session");
const { createDatabase } = require("../server/db/database");
const { createMessageStore } = require("../server/messages/message-store");
const { setupSocketProtocol } = require("../server/protocols/socket");
const { createMetrics, attachSocketMetrics } = require("../server/metrics");

const waitFor = (socket, event) => new Promise((resolve) => socket.once(event, resolve));

test("WebSocket metrics count connections, messages, bytes and send time", async (t) => {
  const db = createDatabase(":memory:");
  const now = Date.now();
  const users = {};
  for (const name of ["alice", "bob"]) {
    users[name] = { id: randomUUID(), token: `${name}-metrics-session` };
    db.prepare("INSERT INTO users (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)")
      .run(users[name].id, name, "test-hash", now);
    db.prepare("INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)")
      .run(hashSessionToken(users[name].token), users[name].id, now + 60000, now);
  }

  const server = http.createServer(express());
  const io = new Server(server);
  const store = createMessageStore(db);
  setupSocketProtocol(io, db, store);
  const metrics = createMetrics();
  attachSocketMetrics(io, metrics);

  server.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  const clients = [];
  const connectAs = (name) => {
    const client = connectClient(url, {
      transports: ["websocket"],
      extraHeaders: { cookie: `chat_session=${users[name].token}` },
      reconnection: false
    });
    clients.push(client);
    return client;
  };
  t.after(async () => {
    clients.forEach((client) => client.disconnect());
    store.close();
    await new Promise((resolve) => io.close(resolve));
    db.close();
  });

  const alice = connectAs("alice");
  const bob = connectAs("bob");
  await Promise.all([waitFor(alice, "connect"), waitFor(bob, "connect")]);
  assert.equal(metrics.snapshot().protocols.ws.activeConnections, 2);

  const message = { id: randomUUID(), recipientId: users.bob.id, body: "Hello over WebSocket" };
  const received = waitFor(bob, "message:new");
  const reply = await alice.emitWithAck("message:send", message);
  assert.equal(reply.ok, true);
  await received;
  // A retry with the same id must not count as a second message.
  assert.equal((await alice.emitWithAck("message:send", message)).duplicate, true);

  const ws = metrics.snapshot().protocols.ws;
  assert.equal(ws.totals.messages, 1);
  assert.equal(ws.latency.send.count, 2);
  assert.ok(ws.totals.bytesIn > 0 && ws.totals.bytesOut > 0, "bytes through the sockets are counted");

  bob.disconnect();
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(metrics.snapshot().protocols.ws.activeConnections, 1);
});
