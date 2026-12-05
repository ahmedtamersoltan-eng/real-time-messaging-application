const assert = require("node:assert/strict");
const test = require("node:test");
const cookieParser = require("cookie-parser");
const express = require("express");

const { createDatabase } = require("../server/db/database");
const { createAuthRouter } = require("../server/routes/auth");

test("registration, login, session lookup, and logout work", async (t) => {
  const db = createDatabase(":memory:");
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use("/api/auth", createAuthRouter(db));

  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(async () => {
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
    db.close();
  });

  const baseUrl = `http://127.0.0.1:${server.address().port}/api/auth`;
  const register = await fetch(`${baseUrl}/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "Alice", password: "correct horse battery" })
  });

  assert.equal(register.status, 201);
  const registered = await register.json();
  assert.equal(registered.user.username, "alice");
  assert.equal(Object.hasOwn(registered.user, "password_hash"), false);

  const duplicate = await fetch(`${baseUrl}/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "ALICE", password: "correct horse battery" })
  });
  assert.equal(duplicate.status, 409);

  const invalidLogin = await fetch(`${baseUrl}/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "alice", password: "wrong password" })
  });
  assert.equal(invalidLogin.status, 401);

  const login = await fetch(`${baseUrl}/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "alice", password: "correct horse battery" })
  });
  assert.equal(login.status, 200);
  const setCookie = login.headers.get("set-cookie");
  assert.match(setCookie, /HttpOnly/i);
  assert.match(setCookie, /SameSite=Lax/i);
  const cookie = setCookie.split(";")[0];

  const me = await fetch(`${baseUrl}/me`, { headers: { cookie } });
  assert.equal(me.status, 200);
  assert.deepEqual(await me.json(), { user: { id: registered.user.id, username: "alice" } });

  const logout = await fetch(`${baseUrl}/logout`, {
    method: "POST",
    headers: { cookie }
  });
  assert.equal(logout.status, 204);

  const afterLogout = await fetch(`${baseUrl}/me`, { headers: { cookie } });
  assert.equal(afterLogout.status, 401);
});

test("registration rejects invalid usernames and passwords", async (t) => {
  const db = createDatabase(":memory:");
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use("/api/auth", createAuthRouter(db));

  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(async () => {
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
    db.close();
  });

  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/auth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "a", password: "short" })
  });

  assert.equal(response.status, 400);
  assert.equal((await response.json()).error.code, "INVALID_USERNAME");

  const invalidPassword = await fetch(`http://127.0.0.1:${server.address().port}/api/auth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "alice", password: "short" })
  });

  assert.equal(invalidPassword.status, 400);
  assert.equal((await invalidPassword.json()).error.code, "INVALID_PASSWORD");
});
