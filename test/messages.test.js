const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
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

  const privateMessage = {
    id: randomUUID(),
    recipientId: userIds.bob,
    body: "Are you free to study?"
  };
  const sentPrivate = await postMessage(baseUrl, tokens.alice, privateMessage);
  assert.equal(sentPrivate.status, 201);
  const sentPrivateBody = await sentPrivate.json();
  assert.equal(sentPrivateBody.message.deliveryStatus, "sent");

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
  assert.equal(firstPollBody.messages[0].deliveryStatus, "delivered");
  assert.ok(firstPollBody.nextCursor > 0);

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
