const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const test = require("node:test");
const cookieParser = require("cookie-parser");
const express = require("express");

const { hashSessionToken } = require("../server/auth/session");
const { createDatabase } = require("../server/db/database");
const { createMessagesRouter } = require("../server/routes/messages");
const { createMetrics, createHttpMetrics, createMetricsRouter } = require("../server/metrics");

test("counts connections, rates and latency per protocol", () => {
  let clock = 1_000_000;
  const metrics = createMetrics({ now: () => clock });

  metrics.connectionOpened("ws");
  metrics.connectionOpened("ws");
  metrics.connectionClosed("ws");

  for (let second = 0; second < 5; second += 1) {
    metrics.recordMessage("ws", 10);
    metrics.recordBytes("ws", 600, 400);
    clock += 1000;
  }
  for (const ms of [10, 20, 30, 40, 100]) {
    metrics.recordLatency("ws", "delivery", ms);
  }

  const ws = metrics.snapshot().protocols.ws;
  assert.equal(ws.reporting, true);
  assert.equal(ws.activeConnections, 1);
  assert.equal(ws.totalConnections, 2);
  assert.equal(ws.messagesPerSec, 10);
  assert.equal(ws.bytesInPerSec, 600);
  assert.equal(ws.bytesOutPerSec, 400);
  assert.equal(ws.history.length, 60);
  assert.deepEqual(ws.latency.delivery, { count: 5, avgMs: 40, p50Ms: 30, p95Ms: 100, maxMs: 100 });

  assert.equal(metrics.snapshot().protocols.rest.reporting, false);

  clock += 10_000;
  assert.equal(metrics.snapshot().protocols.ws.messagesPerSec, 0);

  metrics.reset();
  const afterReset = metrics.snapshot().protocols.ws;
  assert.equal(afterReset.totals.messages, 0);
  assert.equal(afterReset.activeConnections, 1);
  assert.throws(() => metrics.recordMessage("smtp"), /Unknown protocol/);
});

test("REST middleware measures messages, bytes, delivery latency and active clients", async (t) => {
  const db = createDatabase(":memory:");
  const now = Date.now();
  const alice = randomUUID();
  const bob = randomUUID();
  const insertUser = db.prepare(
    "INSERT INTO users (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)"
  );
  insertUser.run(alice, "alice", "test-hash", now);
  insertUser.run(bob, "bob", "test-hash", now);
  const insertSession = db.prepare(
    "INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)"
  );
  insertSession.run(hashSessionToken("alice-token"), alice, now + 60000, now);
  insertSession.run(hashSessionToken("bob-token"), bob, now + 60000, now);

  const metrics = createMetrics();
  const httpMetrics = createHttpMetrics(metrics, db);
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use(httpMetrics.middleware);
  app.use("/api/metrics", createMetricsRouter(metrics, httpMetrics));
  app.use("/api/messages", createMessagesRouter(db));

  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(async () => {
    await new Promise((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
    db.close();
  });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const as = (token) => ({ "content-type": "application/json", cookie: `chat_session=${token}` });

  const message = { id: randomUUID(), recipientId: bob, body: "Hello Bob" };
  const sent = await fetch(`${base}/messages`, {
    method: "POST",
    headers: as("alice-token"),
    body: JSON.stringify(message)
  });
  assert.equal(sent.status, 201);

  // A retry with the same id must not count as a second message.
  await fetch(`${base}/messages`, { method: "POST", headers: as("alice-token"), body: JSON.stringify(message) });

  const ack = await fetch(`${base}/messages/${message.id}/ack`, { method: "POST", headers: as("bob-token") });
  assert.equal(ack.status, 200);

  await fetch(`${base}/messages/${message.id}/ack`, { method: "POST", headers: as("bob-token") });

  // Both apps poll for messages, which is what makes them REST connections.
  await fetch(`${base}/messages/poll?after=0&timeoutMs=0`, { headers: as("alice-token") });
  await fetch(`${base}/messages/poll?after=0&timeoutMs=0`, { headers: as("bob-token") });

  const snapshot = await (await fetch(`${base}/metrics`)).json();
  const rest = snapshot.protocols.rest;
  assert.equal(rest.totals.messages, 1);
  assert.equal(rest.totals.requests, 6);
  assert.ok(rest.totals.bytesIn > 200, "request headers and body are counted");
  assert.ok(rest.totals.bytesOut > 200, "response headers and body are counted");
  assert.equal(rest.latency.send.count, 2);
  assert.equal(rest.latency.delivery.count, 1);
  assert.ok(rest.latency.delivery.avgMs >= 0);
  assert.equal(rest.activeConnections, 2, "alice and bob both polled in the last 3 seconds");
  assert.equal(snapshot.protocols.ws.reporting, false);

  const reset = await fetch(`${base}/metrics/reset`, { method: "POST" });
  assert.equal(reset.status, 204);
  const afterReset = await (await fetch(`${base}/metrics`)).json();
  assert.equal(afterReset.protocols.rest.totals.messages, 0);
});
