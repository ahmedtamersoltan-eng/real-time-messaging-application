/*
 * server/routes/users.js — Member 4 (needed by the UI's people list)
 *
 * GET /api/users -> { users: [{ id, username }] }
 *
 * Returns every registered user except the one who is asking, sorted by
 * username. The UI needs each user's id because POST /api/messages and
 * GET /api/messages?with=<userId> both take ids, not usernames.
 *
 * Only id and username are returned (never password hashes or dates).
 * Online/offline status is not here: that comes from the WebSocket
 * server's presence events (Member 1).
 */
const express = require("express");

const { requireAuth } = require("../middleware/require-auth");

function createUsersRouter(db) {
  const router = express.Router();
  const listOtherUsers = db.prepare(`
    SELECT id, username
    FROM users
    WHERE id != ?
    ORDER BY username COLLATE NOCASE ASC
  `);

  router.get("/", requireAuth(db), (req, res) => {
    return res.json({ users: listOtherUsers.all(req.user.id) });
  });

  return router;
}

module.exports = { createUsersRouter };
