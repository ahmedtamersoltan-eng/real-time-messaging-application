const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const test = require("node:test");
const cookieParser = require("cookie-parser");
const express = require("express");

const { hashSessionToken } = require("../server/auth/session");
const { createDatabase } = require("../server/db/database");
const { createUsersRouter } = require("../server/routes/users");

test("lists other users without private fields and requires login", async (t) => {
  const db = createDatabase(":memory:");
  const now = Date.now();
  const ids = { alice: randomUUID(), bob: randomUUID(), cara: randomUUID() };

  const insertUser = db.prepare(
    "INSERT INTO users (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)"
  );
  // Inserted out of order to check that the response is sorted.
  for (const name of ["cara", "alice", "bob"]) {
    insertUser.run(ids[name], name, "test-hash", now);
  }
  db.prepare(
    "INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)"
  ).run(hashSessionToken("alice-token"), ids.alice, now + 60000, now);

  const app = express();
  app.use(cookieParser());
  app.use("/api/users", createUsersRouter(db));
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(async () => {
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
    db.close();
  });

  const url = `http://127.0.0.1:${server.address().port}/api/users`;

  const anonymous = await fetch(url);
  assert.equal(anonymous.status, 401);

  const response = await fetch(url, { headers: { cookie: "chat_session=alice-token" } });
  assert.equal(response.status, 200);
  const body = await response.json();

  // Alice is not in her own list, the others are sorted, and only id + username are sent.
  assert.deepEqual(body.users, [
    { id: ids.bob, username: "bob" },
    { id: ids.cara, username: "cara" }
  ]);
});
