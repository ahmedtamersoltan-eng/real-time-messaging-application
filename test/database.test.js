const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const BetterSqlite3 = require("better-sqlite3");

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
    INSERT INTO messages (sequence, id, sender_id, recipient_id, group_id, body, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);

  insertMessage.run(1, "message-1", "user-1", "user-2", null, "Hello", Date.now());
  assert.throws(
    () =>
      insertMessage.run(2, "message-2", "user-1", "user-2", "group-1", "Hello", Date.now()),
    /CHECK constraint failed/
  );
  assert.throws(
    () => insertMessage.run(2, "message-3", "user-1", null, null, "Hello", Date.now()),
    /CHECK constraint failed/
  );
});

test("migrates existing message rows to ordered cursors", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "chat-db-migration-"));
  const databasePath = path.join(directory, "legacy.sqlite");
  let migratedDatabase;

  t.after(() => {
    if (migratedDatabase) {
      migratedDatabase.close();
    }
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const legacyDatabase = new BetterSqlite3(databasePath);
  legacyDatabase.exec(`
    CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      sender_id TEXT NOT NULL,
      recipient_id TEXT,
      group_id TEXT,
      body TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    INSERT INTO messages (id, sender_id, recipient_id, body, created_at)
    VALUES ('legacy-message', 'sender', 'recipient', 'Old message', 1);
    PRAGMA user_version = 1;
  `);
  legacyDatabase.close();

  migratedDatabase = createDatabase(databasePath);
  const migratedMessage = migratedDatabase
    .prepare("SELECT id, sequence FROM messages WHERE id = ?")
    .get("legacy-message");

  assert.deepEqual(migratedMessage, { id: "legacy-message", sequence: 1 });
  assert.equal(migratedDatabase.pragma("user_version", { simple: true }), 2);
});

test("keeps saved messages after closing and reopening the database", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "chat-db-persistence-"));
  const databasePath = path.join(directory, "chat.sqlite");
  let db;

  t.after(() => {
    if (db && db.open) {
      db.close();
    }
    fs.rmSync(directory, { recursive: true, force: true });
  });

  db = createDatabase(databasePath);
  db.prepare(`
    INSERT INTO users (id, username, password_hash, created_at)
    VALUES (?, ?, ?, ?)
  `).run("sender", "sender", "test-hash", 1000);
  db.prepare(`
    INSERT INTO users (id, username, password_hash, created_at)
    VALUES (?, ?, ?, ?)
  `).run("recipient", "recipient", "test-hash", 1000);
  db.prepare(`
    INSERT INTO messages
      (sequence, id, sender_id, recipient_id, body, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(1, "persistent-message", "sender", "recipient", "Still here", 2000);
  db.close();

  db = createDatabase(databasePath);
  const message = db
    .prepare("SELECT id, body, sequence FROM messages WHERE id = ?")
    .get("persistent-message");

  assert.deepEqual(message, {
    id: "persistent-message",
    body: "Still here",
    sequence: 1
  });
});
