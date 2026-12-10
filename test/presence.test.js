const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const test = require("node:test");
const cookieParser = require("cookie-parser");
const express = require("express");

const { hashSessionToken } = require("../server/auth/session");
const { createDatabase } = require("../server/db/database");
const { createPresence, createPresenceMiddleware, ONLINE_WINDOW_MS } = require("../server/presence/presence");
const { createUsersRouter } = require("../server/routes/users");

test("a user is online while polling or connected, and goes offline after the window", () => {
  let clock = 1_000_000;
  const presence = createPresence({ now: () => clock });

  assert.equal(presence.isOnline("bob"), false);
  presence.pollStarted("bob");
  clock += ONLINE_WINDOW_MS * 3;
  assert.equal(presence.isOnline("bob"), true, "an open poll keeps the user online");

  presence.pollEnded("bob");
  clock += ONLINE_WINDOW_MS - 1;
  assert.equal(presence.isOnline("bob"), true, "short gap between polls");
  clock += 2;
  assert.equal(presence.isOnline("bob"), false);

  presence.socketConnected("cara");
  clock += ONLINE_WINDOW_MS * 3;
  assert.deepEqual(presence.onlineUserIds(), ["cara"]);
  presence.socketDisconnected("cara");
  assert.equal(presence.isOnline("cara"), false, "closing the last socket is immediate");

  presence.socketConnected("dan");
  presence.loggedOut("dan");
  assert.equal(presence.isOnline("dan"), false, "logging out is immediate");
});

test("GET /api/users and /api/users/online report who is online", async (t) => {
  const db = createDatabase(":memory:");
  const now = Date.now();
  const ids = { alice: randomUUID(), bob: randomUUID(), cara: randomUUID() };
  const insertUser = db.prepare(
    "INSERT INTO users (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)"
  );
  const insertSession = db.prepare(
    "INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)"
  );
  for (const [name, id] of Object.entries(ids)) {
    insertUser.run(id, name, "test-hash", now);
    insertSession.run(hashSessionToken(`${name}-token`), id, now + 60000, now);
  }

  const presence = createPresence();
  const app = express();
  app.use(cookieParser());
  app.use(createPresenceMiddleware(presence, db));
  app.use("/api/users", createUsersRouter(db, presence));
  app.post("/api/auth/logout", (req, res) => res.status(204).end());
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(async () => {
    await new Promise((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
    db.close();
  });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const as = (name) => ({ headers: { cookie: `chat_session=${name}-token` } });

  // Bob makes a request, so he is online; Cara has not been seen.
  await fetch(`${base}/users`, as("bob"));
  const { users } = await (await fetch(`${base}/users`, as("alice"))).json();
  assert.deepEqual(
    users.map((u) => [u.username, u.online]),
    [["bob", true], ["cara", false]]
  );
  const { online } = await (await fetch(`${base}/users/online`, as("alice"))).json();
  assert.deepEqual(online, [ids.bob], "alice is not listed to herself");

  await fetch(`${base}/auth/logout`, { method: "POST", ...as("bob") });
  const after = await (await fetch(`${base}/users/online`, as("alice"))).json();
  assert.deepEqual(after.online, []);
});
