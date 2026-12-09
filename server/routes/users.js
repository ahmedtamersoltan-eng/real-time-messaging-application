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

  // Everyone except the logged-in user, for the people list.
  router.get("/", requireAuth(db), (req, res) => {
    return res.json({ users: listOtherUsers.all(req.user.id) });
  });

  return router;
}

module.exports = { createUsersRouter };
