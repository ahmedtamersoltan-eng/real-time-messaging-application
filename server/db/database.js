const fs = require("node:fs");
const path = require("node:path");

const BetterSqlite3 = require("better-sqlite3");

const DATABASE_VERSION = 2;
const DEFAULT_DATABASE_PATH = path.join(__dirname, "..", "..", "data", "chat.sqlite");

const INITIAL_SCHEMA = `
  CREATE TABLE users (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL COLLATE NOCASE UNIQUE,
    password_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE sessions (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE INDEX idx_sessions_user_id ON sessions(user_id);
  CREATE INDEX idx_sessions_expires_at ON sessions(expires_at);

  CREATE TABLE chat_groups (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    created_by TEXT NOT NULL REFERENCES users(id),
    created_at INTEGER NOT NULL
  );

  CREATE TABLE group_members (
    group_id TEXT NOT NULL REFERENCES chat_groups(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    joined_at INTEGER NOT NULL,
    PRIMARY KEY (group_id, user_id)
  );

  CREATE INDEX idx_group_members_user_id ON group_members(user_id);

  CREATE TABLE messages (
    sequence INTEGER NOT NULL UNIQUE,
    id TEXT PRIMARY KEY,
    sender_id TEXT NOT NULL REFERENCES users(id),
    recipient_id TEXT REFERENCES users(id),
    group_id TEXT REFERENCES chat_groups(id),
    body TEXT NOT NULL CHECK (length(trim(body)) > 0),
    created_at INTEGER NOT NULL,
    CHECK (
      (recipient_id IS NOT NULL AND group_id IS NULL) OR
      (recipient_id IS NULL AND group_id IS NOT NULL)
    )
  );

  CREATE INDEX idx_messages_sender_recipient_created
    ON messages(sender_id, recipient_id, created_at DESC);
  CREATE INDEX idx_messages_recipient_sender_created
    ON messages(recipient_id, sender_id, created_at DESC);
  CREATE INDEX idx_messages_group_created
    ON messages(group_id, created_at DESC);

  CREATE TABLE delivery_status (
    message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    status TEXT NOT NULL CHECK (status IN ('pending', 'sent', 'delivered')),
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (message_id, user_id)
  );

  CREATE INDEX idx_delivery_status_user_status
    ON delivery_status(user_id, status);
`;

function createDatabase(databasePath = process.env.DATABASE_PATH || DEFAULT_DATABASE_PATH) {
  const resolvedPath = databasePath === ":memory:" ? databasePath : path.resolve(databasePath);

  if (resolvedPath !== ":memory:") {
    fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
  }

  const db = new BetterSqlite3(resolvedPath);
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");

  if (resolvedPath !== ":memory:") {
    db.pragma("journal_mode = WAL");
  }

  const currentVersion = db.pragma("user_version", { simple: true });
  if (currentVersion > DATABASE_VERSION) {
    db.close();
    throw new Error(
      `Database version ${currentVersion} is newer than supported version ${DATABASE_VERSION}`
    );
  }

  if (currentVersion === 0) {
    const initializeSchema = db.transaction(() => {
      db.exec(INITIAL_SCHEMA);
      db.pragma(`user_version = ${DATABASE_VERSION}`);
    });

    initializeSchema();
  } else if (currentVersion === 1) {
    const addMessageSequence = db.transaction(() => {
      db.exec(`
        ALTER TABLE messages ADD COLUMN sequence INTEGER;
        UPDATE messages SET sequence = rowid;
        CREATE UNIQUE INDEX idx_messages_sequence ON messages(sequence);
      `);
      db.pragma(`user_version = ${DATABASE_VERSION}`);
    });

    addMessageSequence();
  }

  return db;
}

module.exports = { createDatabase };
