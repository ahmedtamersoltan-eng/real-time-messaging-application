const { randomUUID } = require("node:crypto");
const express = require("express");

const { hashPassword, verifyPassword } = require("../auth/passwords");
const {
  clearSessionCookie,
  createSessionToken,
  hashSessionToken,
  SESSION_COOKIE_NAME,
  SESSION_TTL_MS,
  setSessionCookie
} = require("../auth/session");
const { requireAuth } = require("../middleware/require-auth");

const USERNAME_PATTERN = /^[a-zA-Z0-9_]{3,30}$/;
const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_LENGTH = 128;

function asyncRoute(handler) {
  return (req, res, next) => {
    Promise.resolve(handler(req, res, next)).catch(next);
  };
}

function sendError(res, status, code, message) {
  return res.status(status).json({ error: { code, message } });
}

function createAuthRouter(db) {
  const router = express.Router();
  const insertUser = db.prepare(`
    INSERT INTO users (id, username, password_hash, created_at)
    VALUES (?, ?, ?, ?)
  `);
  const findUserByUsername = db.prepare(`
    SELECT id, username, password_hash, created_at
    FROM users
    WHERE username = ?
  `);
  const insertSession = db.prepare(`
    INSERT INTO sessions (token_hash, user_id, expires_at, created_at)
    VALUES (?, ?, ?, ?)
  `);
  const deleteSession = db.prepare("DELETE FROM sessions WHERE token_hash = ?");

  router.post(
    "/register",
    asyncRoute(async (req, res) => {
      const username =
        typeof req.body?.username === "string" ? req.body.username.trim().toLowerCase() : "";
      const password = typeof req.body?.password === "string" ? req.body.password : "";

      if (!USERNAME_PATTERN.test(username)) {
        return sendError(
          res,
          400,
          "INVALID_USERNAME",
          "Username must be 3-30 characters and use only letters, numbers, or underscores."
        );
      }

      if (password.length < MIN_PASSWORD_LENGTH || password.length > MAX_PASSWORD_LENGTH) {
        return sendError(
          res,
          400,
          "INVALID_PASSWORD",
          `Password must be between ${MIN_PASSWORD_LENGTH} and ${MAX_PASSWORD_LENGTH} characters.`
        );
      }

      if (findUserByUsername.get(username)) {
        return sendError(res, 409, "USERNAME_TAKEN", "That username is already registered.");
      }

      const user = {
        id: randomUUID(),
        username,
        createdAt: Date.now()
      };
      const passwordHash = await hashPassword(password);

      try {
        insertUser.run(user.id, user.username, passwordHash, user.createdAt);
      } catch (error) {
        if (error.code === "SQLITE_CONSTRAINT_UNIQUE") {
          return sendError(res, 409, "USERNAME_TAKEN", "That username is already registered.");
        }
        throw error;
      }

      return res.status(201).json({ user });
    })
  );

  router.post(
    "/login",
    asyncRoute(async (req, res) => {
      const username =
        typeof req.body?.username === "string" ? req.body.username.trim().toLowerCase() : "";
      const password = typeof req.body?.password === "string" ? req.body.password : "";
      const user = findUserByUsername.get(username);

      if (!user || !(await verifyPassword(password, user.password_hash))) {
        return sendError(res, 401, "INVALID_CREDENTIALS", "Username or password is incorrect.");
      }

      const now = Date.now();
      const token = createSessionToken();
      const tokenHash = hashSessionToken(token);
      db.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(now);
      insertSession.run(tokenHash, user.id, now + SESSION_TTL_MS, now);
      setSessionCookie(res, token);

      return res.json({
        user: { id: user.id, username: user.username, createdAt: user.created_at }
      });
    })
  );

  router.post("/logout", (req, res) => {
    const token = req.cookies[SESSION_COOKIE_NAME];
    if (token) {
      deleteSession.run(hashSessionToken(token));
    }

    clearSessionCookie(res);
    return res.status(204).end();
  });

  router.get("/me", requireAuth(db), (req, res) => {
    return res.json({ user: req.user });
  });

  return router;
}

module.exports = { createAuthRouter };