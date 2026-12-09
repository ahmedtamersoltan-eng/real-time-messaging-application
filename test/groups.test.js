
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const test = require("node:test");
const cookieParser = require("cookie-parser");
const express = require("express");

const { hashSessionToken } = require("../server/auth/session");
const { createDatabase } = require("../server/db/database");
const { createGroupsRouter } = require("../server/groups/group-routes");

test("group management supports creation, membership, permissions, and leaving", async (t) => {
  const db = createDatabase(":memory:");
  const now = Date.now();

  const users = {
    alice: { id: randomUUID(), token: "alice-group-session" },
    bob: { id: randomUUID(), token: "bob-group-session" },
    cara: { id: randomUUID(), token: "cara-group-session" }
  };

  const insertUser = db.prepare(`
    INSERT INTO users (id, username, password_hash, created_at)
    VALUES (?, ?, ?, ?)
  `);

  const insertSession = db.prepare(`
    INSERT INTO sessions (token_hash, user_id, expires_at, created_at)
    VALUES (?, ?, ?, ?)
  `);

  for (const [username, user] of Object.entries(users)) {
    insertUser.run(user.id, username, "test-hash", now);

    insertSession.run(
      hashSessionToken(user.token),
      user.id,
      now + 60000,
      now
    );
  }

  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use("/api/groups", createGroupsRouter(db));

  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));

  t.after(async () => {
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });

    db.close();
  });

  const baseUrl = `http://127.0.0.1:${server.address().port}/api/groups`;

  async function request(path, username, options = {}) {
    const user = users[username];

    return fetch(`${baseUrl}${path}`, {
      ...options,
      headers: {
        ...(options.body ? { "content-type": "application/json" } : {}),
        ...(user ? { cookie: `chat_session=${user.token}` } : {}),
        ...options.headers
      }
    });
  }

  // 1. Unauthenticated users cannot access groups.
  const unauthenticated = await request("/", null);
  assert.equal(unauthenticated.status, 401);

  // 2. Alice creates a group.
  const createdResponse = await request("/", "alice", {
    method: "POST",
    body: JSON.stringify({ name: "Study Group" })
  });

  assert.equal(createdResponse.status, 201);

  const createdBody = await createdResponse.json();
  const groupId = createdBody.group.id;

  assert.equal(createdBody.group.name, "Study Group");
  assert.equal(createdBody.group.createdBy, users.alice.id);

  // 3. The creator is automatically added as a member.
  const aliceMembers = await request(`/${groupId}/members`, "alice");
  const aliceMembersBody = await aliceMembers.json();

  assert.equal(aliceMembers.status, 200);
  assert.equal(aliceMembersBody.members.length, 1);
  assert.equal(aliceMembersBody.members[0].id, users.alice.id);

  // 4. Alice adds Bob.
  const addBob = await request(`/${groupId}/members`, "alice", {
    method: "POST",
    body: JSON.stringify({ userId: users.bob.id })
  });

  assert.equal(addBob.status, 201);

  // 5. Adding Bob again must be rejected.
  const duplicateBob = await request(`/${groupId}/members`, "alice", {
    method: "POST",
    body: JSON.stringify({ userId: users.bob.id })
  });

  assert.equal(duplicateBob.status, 409);

  // 6. Bob cannot add another member because he is not the creator.
  const unauthorizedAdd = await request(`/${groupId}/members`, "bob", {
    method: "POST",
    body: JSON.stringify({ userId: users.cara.id })
  });

  assert.equal(unauthorizedAdd.status, 403);

  // 7. Bob can see the group members.
  const bobMembers = await request(`/${groupId}/members`, "bob");
  const bobMembersBody = await bobMembers.json();

  assert.equal(bobMembers.status, 200);
  assert.equal(bobMembersBody.members.length, 2);

  // 8. Bob can see the group in his group list.
  const bobGroups = await request("/", "bob");
  const bobGroupsBody = await bobGroups.json();

  assert.equal(bobGroups.status, 200);
  assert.equal(bobGroupsBody.groups.length, 1);
  assert.equal(bobGroupsBody.groups[0].id, groupId);

  // 9. Bob leaves the group.
  const bobLeaves = await request(`/${groupId}/members/me`, "bob", {
    method: "DELETE"
  });

  assert.equal(bobLeaves.status, 204);

  const bobGroupsAfterLeaving = await request("/", "bob");
  assert.equal(
    (await bobGroupsAfterLeaving.json()).groups.length,
    0
  );

  // 10. Alice adds Cara.
  const addCara = await request(`/${groupId}/members`, "alice", {
    method: "POST",
    body: JSON.stringify({ userId: users.cara.id })
  });

  assert.equal(addCara.status, 201);

  // 11. Alice leaves. Cara should become the new group creator.
  const aliceLeaves = await request(`/${groupId}/members/me`, "alice", {
    method: "DELETE"
  });

  assert.equal(aliceLeaves.status, 204);

  const caraGroups = await request("/", "cara");
  const caraGroupsBody = await caraGroups.json();

  assert.equal(caraGroups.status, 200);
  assert.equal(caraGroupsBody.groups.length, 1);
  assert.equal(caraGroupsBody.groups[0].createdBy, users.cara.id);

  // 12. Cara is now the only member and cannot leave.
  const caraLeaves = await request(`/${groupId}/members/me`, "cara", {
    method: "DELETE"
  });

  assert.equal(caraLeaves.status, 409);

  // 13. A user who is not a member cannot view group members.
  const unauthorizedView = await request(`/${groupId}/members`, "bob");

  assert.equal(unauthorizedView.status, 403);
});
