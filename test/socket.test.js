const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const http = require("node:http");
const test = require("node:test");
const cookieParser = require("cookie-parser");
const express = require("express");
const { Server } = require("socket.io");
const { io: connectClient } = require("socket.io-client");

const { hashSessionToken } = require("../server/auth/session");
const { createDatabase } = require("../server/db/database");
const { createMessageStore } = require("../server/messages/message-store");
const { setupSocketProtocol } = require("../server/protocols/socket");
const { createMessagesRouter } = require("../server/routes/messages");

function waitFor(socket, eventName) {
  return new Promise((resolve) => socket.once(eventName, resolve));
}

test("WebSocket protocol checks login, routes messages, and tracks presence", async (t) => {
  const db = createDatabase(":memory:");
  const now = Date.now();
  const users = {};
  for (const name of ["alice", "bob", "cara"]) {
    users[name] = { id: randomUUID(), token: `${name}-test-session` };
    db.prepare("INSERT INTO users (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)")
      .run(users[name].id, name, "test-hash", now);
    db.prepare("INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)")
      .run(hashSessionToken(users[name].token), users[name].id, now + 60000, now);
  }

  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use("/api/messages", createMessagesRouter(db));
  const server = http.createServer(app);
  const io = new Server(server);
  const store = createMessageStore(db);
  const socketProtocol = setupSocketProtocol(io, db, store);

  server.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const clients = [];
  function connectAs(name) {
    const headers = name ? { cookie: `chat_session=${users[name].token}` } : {};
    const client = connectClient(baseUrl, {
      transports: ["websocket"],
      extraHeaders: headers,
      reconnection: false
    });
    clients.push(client);
    return client;
  }

  t.after(async () => {
    for (const client of clients) {
      client.disconnect();
    }
    store.close();
    await new Promise((resolve) => io.close(resolve));
    db.close();
  });

  const stranger = connectAs(null);
  const refused = await waitFor(stranger, "connect_error");
  assert.equal(refused.message, "AUTH_REQUIRED");

  const alice = connectAs("alice");
  const aliceList = await waitFor(alice, "presence:list");
  assert.deepEqual(aliceList.users, [{ userId: users.alice.id, username: "alice" }]);

  const bobOnline = waitFor(alice, "presence");
  const bob = connectAs("bob");
  await waitFor(bob, "connect");
  assert.deepEqual(await bobOnline, { userId: users.bob.id, username: "bob", online: true });

  const cara = connectAs("cara");
  await waitFor(cara, "connect");
  const caraInbox = [];
  cara.on("message:new", (message) => caraInbox.push(message));

  const message = { id: randomUUID(), recipientId: users.bob.id, body: "hi Bob" };
  const bobReceives = waitFor(bob, "message:new");
  const ack = await alice.emitWithAck("message:send", message);
  assert.equal(ack.ok, true);
  assert.equal(ack.duplicate, false);
  const received = await bobReceives;
  assert.equal(received.body, "hi Bob");
  assert.equal(received.senderId, users.alice.id);

  const retry = await alice.emitWithAck("message:send", message);
  assert.equal(retry.duplicate, true);

  const invalid = await alice.emitWithAck("message:send", { id: "not-a-uuid", body: "x" });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.error.code, "INVALID_MESSAGE_ID");

  const restMessage = { id: randomUUID(), recipientId: users.bob.id, body: "sent over REST" };
  const bobReceivesRest = waitFor(bob, "message:new");
  const restResponse = await fetch(`${baseUrl}/api/messages`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      cookie: `chat_session=${users.cara.token}`
    },
    body: JSON.stringify(restMessage)
  });
  assert.equal(restResponse.status, 201);
  assert.equal((await bobReceivesRest).body, "sent over REST");

  assert.deepEqual(caraInbox, []);

  const bobOffline = waitFor(alice, "presence");
  bob.disconnect();
  assert.deepEqual(await bobOffline, { userId: users.bob.id, username: "bob", online: false });

  const metrics = socketProtocol.getMetrics();
  assert.equal(metrics.messagesIn, 3);
  assert.equal(metrics.messagesOut, 2);
});