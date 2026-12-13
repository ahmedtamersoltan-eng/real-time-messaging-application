const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const cookieParser = require("cookie-parser");
const express = require("express");

const { hashSessionToken } = require("../server/auth/session");
const { createDatabase } = require("../server/db/database");
const { createMessagesRouter } = require("../server/routes/messages");

async function postMessage(baseUrl, token, message) {
  return fetch(baseUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      cookie: `chat_session=${token}`
    },
    body: JSON.stringify(message)
  });
}

test("authenticated private and group messages persist, deduplicate, and poll", async (t) => {
  const db = createDatabase(":memory:");
  const userIds = {
    alice: randomUUID(),
    bob: randomUUID(),
    cara: randomUUID()
  };
  const tokens = {
    alice: "alice-test-session",
    bob: "bob-test-session",
    cara: "cara-test-session"
  };
  const now = Date.now();

  const insertUser = db.prepare(`
    INSERT INTO users (id, username, password_hash, created_at)
    VALUES (?, ?, ?, ?)
  `);
  for (const [username, id] of Object.entries(userIds)) {
    insertUser.run(id, username, "test-hash", now);
  }

  const insertSession = db.prepare(`
    INSERT INTO sessions (token_hash, user_id, expires_at, created_at)
    VALUES (?, ?, ?, ?)
  `);
  for (const [username, token] of Object.entries(tokens)) {
    insertSession.run(hashSessionToken(token), userIds[username], now + 60000, now);
  }

  const groupId = randomUUID();
  db.prepare("INSERT INTO chat_groups (id, name, created_by, created_at) VALUES (?, ?, ?, ?)").run(
    groupId,
    "Study group",
    userIds.alice,
    now
  );
  const addMember = db.prepare(
    "INSERT INTO group_members (group_id, user_id, joined_at) VALUES (?, ?, ?)"
  );
  addMember.run(groupId, userIds.alice, now);
  addMember.run(groupId, userIds.bob, now);

  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use("/api/messages", createMessagesRouter(db));

  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(async () => {
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
    db.close();
  });

  const baseUrl = `http://127.0.0.1:${server.address().port}/api/messages`;
  const unauthenticated = await fetch(baseUrl, { method: "POST" });
  assert.equal(unauthenticated.status, 401);
  const unauthenticatedHistory = await fetch(`${baseUrl}?with=${userIds.alice}`);
  assert.equal(unauthenticatedHistory.status, 401);

  const privateMessage = {
    id: randomUUID(),
    recipientId: userIds.bob,
    body: "\tAre you free to study?\n"
  };
  const sentPrivate = await postMessage(baseUrl, tokens.alice, privateMessage);
  assert.equal(sentPrivate.status, 201);
  const sentPrivateBody = await sentPrivate.json();
  assert.equal(sentPrivateBody.message.deliveryStatus, "sent");
  assert.equal(sentPrivateBody.message.body, privateMessage.body);

  const retriedPrivate = await postMessage(baseUrl, tokens.alice, privateMessage);
  assert.equal(retriedPrivate.status, 200);
  assert.equal((await retriedPrivate.json()).duplicate, true);

  const conflictingRetry = await postMessage(baseUrl, tokens.alice, {
    ...privateMessage,
    body: "Different content with the same ID"
  });
  assert.equal(conflictingRetry.status, 409);

  const groupMessage = {
    id: randomUUID(),
    groupId,
    body: "Group meeting at six?"
  };
  const sentGroup = await postMessage(baseUrl, tokens.alice, groupMessage);
  assert.equal(sentGroup.status, 201);

  const firstPoll = await fetch(
    `${baseUrl}/poll?after=0&timeoutMs=0`,
    { headers: { cookie: `chat_session=${tokens.bob}` } }
  );
  const firstPollBody = await firstPoll.json();
  assert.equal(firstPoll.status, 200);
  assert.deepEqual(
    firstPollBody.messages.map((message) => message.body),
    [privateMessage.body, groupMessage.body]
  );
  assert.equal(firstPollBody.messages[0].deliveryStatus, "sent");
  assert.equal(firstPollBody.messages[1].deliveryStatus, "sent");
  assert.ok(firstPollBody.nextCursor > 0);
  
const privateAck = await fetch(
  `${baseUrl}/${privateMessage.id}/ack`,
  {
    method: "POST",
    headers: { cookie: `chat_session=${tokens.bob}` }
  }
);

assert.equal(privateAck.status, 200);
assert.equal((await privateAck.json()).acknowledged, true);

// Bob acknowledges the group message.
const groupAck = await fetch(
  `${baseUrl}/${groupMessage.id}/ack`,
  {
    method: "POST",
    headers: { cookie: `chat_session=${tokens.bob}` }
  }
);

assert.equal(groupAck.status, 200);
assert.equal((await groupAck.json()).acknowledged, true);

// A repeated acknowledgement should be safe.
const repeatedAck = await fetch(
  `${baseUrl}/${privateMessage.id}/ack`,
  {
    method: "POST",
    headers: { cookie: `chat_session=${tokens.bob}` }
  }
);

assert.equal(repeatedAck.status, 200);

const repeatedAckBody = await repeatedAck.json();
assert.equal(repeatedAckBody.acknowledged, true);
assert.equal(repeatedAckBody.alreadyAcknowledged, true);

// Cara must not acknowledge Bob's message.
const unauthorizedAck = await fetch(
  `${baseUrl}/${privateMessage.id}/ack`,
  {
    method: "POST",
    headers: { cookie: `chat_session=${tokens.cara}` }
  }
);

assert.equal(unauthorizedAck.status, 404);

const unauthorizedAckBody = await unauthorizedAck.json();
assert.equal(
  unauthorizedAckBody.error.code,
  "DELIVERY_NOT_FOUND"
);

  const privateHistory = await fetch(
    `${baseUrl}?with=${userIds.alice}&after=0`,
    { headers: { cookie: `chat_session=${tokens.bob}` } }
  );
  const privateHistoryBody = await privateHistory.json();
  assert.deepEqual(
    privateHistoryBody.messages.map((message) => message.body),
    [privateMessage.body]
  );
  assert.equal(privateHistoryBody.messages[0].deliveryStatus, "delivered");

  const otherUsersHistory = await fetch(
    `${baseUrl}?with=${userIds.alice}&after=0`,
    { headers: { cookie: `chat_session=${tokens.cara}` } }
  );
  assert.deepEqual((await otherUsersHistory.json()).messages, []);

  const longPoll = fetch(
    `${baseUrl}/poll?after=${firstPollBody.nextCursor}&timeoutMs=3000`,
    { headers: { cookie: `chat_session=${tokens.bob}` } }
  );
  await new Promise((resolve) => setTimeout(resolve, 50));
  const incoming = await postMessage(baseUrl, tokens.cara, {
    id: randomUUID(),
    recipientId: userIds.bob,
    body: "Long polling found this."
  });
  assert.equal(incoming.status, 201);

  const longPollResponse = await longPoll;
  const longPollBody = await longPollResponse.json();
  assert.equal(longPollResponse.status, 200);
  assert.equal(longPollBody.messages[0].body, "Long polling found this.");
});

test("group messages require group membership", async (t) => {
  const db = createDatabase(":memory:");
  const senderId = randomUUID();
  const otherId = randomUUID();
  const groupId = randomUUID();
  const token = "not-a-member-session";
  const now = Date.now();
  const insertUser = db.prepare(`
    INSERT INTO users (id, username, password_hash, created_at)
    VALUES (?, ?, ?, ?)
  `);
  insertUser.run(senderId, "sender", "test-hash", now);
  insertUser.run(otherId, "other", "test-hash", now);
  db.prepare("INSERT INTO chat_groups (id, name, created_by, created_at) VALUES (?, ?, ?, ?)").run(
    groupId,
    "Private group",
    senderId,
    now
  );
  db.prepare(`
    INSERT INTO sessions (token_hash, user_id, expires_at, created_at)
    VALUES (?, ?, ?, ?)
  `).run(hashSessionToken(token), otherId, now + 60000, now);

  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use("/api/messages", createMessagesRouter(db));
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(async () => {
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
    db.close();
  });

  const response = await postMessage(
    `http://127.0.0.1:${server.address().port}/api/messages`,
    token,
    { id: randomUUID(), groupId, body: "Not allowed" }
  );

  assert.equal(response.status, 403);
  assert.equal((await response.json()).error.code, "NOT_GROUP_MEMBER");

  const history = await fetch(
    `http://127.0.0.1:${server.address().port}/api/messages?groupId=${groupId}`,
    { headers: { cookie: `chat_session=${token}` } }
  );
  assert.equal(history.status, 403);
});

test("a message sent through REST is available from history after reopening SQLite", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "chat-api-persistence-"));
  const databasePath = path.join(directory, "chat.sqlite");
  const senderId = randomUUID();
  const recipientId = randomUUID();
  const senderToken = "persistent-sender-session";
  const recipientToken = "persistent-recipient-session";
  const now = Date.now();
  let db = createDatabase(databasePath);
  let server;

  const insertUser = db.prepare(`
    INSERT INTO users (id, username, password_hash, created_at)
    VALUES (?, ?, ?, ?)
  `);
  insertUser.run(senderId, "sender", "test-hash", now);
  insertUser.run(recipientId, "recipient", "test-hash", now);
  const insertSession = db.prepare(`
    INSERT INTO sessions (token_hash, user_id, expires_at, created_at)
    VALUES (?, ?, ?, ?)
  `);
  insertSession.run(hashSessionToken(senderToken), senderId, now + 60000, now);
  insertSession.run(hashSessionToken(recipientToken), recipientId, now + 60000, now);

  async function startServer(database) {
    const app = express();
    app.use(express.json());
    app.use(cookieParser());
    app.use("/api/messages", createMessagesRouter(database));
    const nextServer = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => nextServer.once("listening", resolve));
    return nextServer;
  }

  async function stopServer(target) {
    if (target && target.listening) {
      await new Promise((resolve, reject) => {
        target.close((error) => (error ? reject(error) : resolve()));
      });
    }
  }

  t.after(async () => {
    await stopServer(server);
    if (db.open) {
      db.close();
    }
    fs.rmSync(directory, { recursive: true, force: true });
  });

  server = await startServer(db);
  const baseUrl = `http://127.0.0.1:${server.address().port}/api/messages`;
  const originalMessage = {
    id: randomUUID(),
    recipientId,
    body: "Persist this across a restart."
  };
  const sent = await postMessage(baseUrl, senderToken, originalMessage);
  assert.equal(sent.status, 201);

  await stopServer(server);
  server = null;
  db.close();

  db = createDatabase(databasePath);
  server = await startServer(db);
  const history = await fetch(
    `http://127.0.0.1:${server.address().port}/api/messages?with=${senderId}&after=0`,
    { headers: { cookie: `chat_session=${recipientToken}` } }
  );
  const result = await history.json();

  assert.equal(history.status, 200);
  assert.equal(result.messages.length, 1);
  assert.equal(result.messages[0].id, originalMessage.id);
  assert.equal(result.messages[0].body, originalMessage.body);
});
