const assert = require("node:assert/strict");
const test = require("node:test");

const { createDatabase } = require("../server/db/database");

function insertUser(db, id, username) {
  db.prepare(
    "INSERT INTO users (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)"
  ).run(id, username, "test-hash", Date.now());
}

test("initializes the messaging schema with foreign keys enabled", (t) => {
  const db = createDatabase(":memory:");
  t.after(() => db.close());

  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all()
    .map((row) => row.name);

  assert.deepEqual(tables, [
    "chat_groups",
    "delivery_status",
    "group_members",
    "messages",
    "sessions",
    "users"
  ]);
  assert.equal(db.pragma("foreign_keys", { simple: true }), 1);
});

test("enforces case-insensitive usernames and exactly one message destination", (t) => {
  const db = createDatabase(":memory:");
  t.after(() => db.close());

  insertUser(db, "user-1", "Alice");
  insertUser(db, "user-2", "Bob");

  assert.throws(() => insertUser(db, "user-3", "alice"), /UNIQUE constraint failed/);

  const insertMessage = db.prepare(`
    INSERT INTO messages (id, sender_id, recipient_id, group_id, body, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `);

  insertMessage.run("message-1", "user-1", "user-2", null, "Hello", Date.now());
  assert.throws(
    () => insertMessage.run("message-2", "user-1", "user-2", "group-1", "Hello", Date.now()),
    /CHECK constraint failed/
  );
  assert.throws(
    () => insertMessage.run("message-3", "user-1", null, null, "Hello", Date.now()),
    /CHECK constraint failed/
  );
});
