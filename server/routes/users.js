const express = require("express");

const { requireAuth } = require("../middleware/require-auth");

function createUsersRouter(db, presence) {
  const router = express.Router();
  const listOtherUsers = db.prepare(`
    SELECT id, username
    FROM users
    WHERE id != ?
    ORDER BY username COLLATE NOCASE ASC
  `);
  const isOnline = (userId) => (presence ? presence.isOnline(userId) : false);

  // Everyone except the logged-in user, for the people list.
  router.get("/", requireAuth(db), (req, res) => {
    const users = listOtherUsers.all(req.user.id).map((user) => ({
      ...user,
      online: isOnline(user.id)
    }));
    return res.json({ users });
  });

  // Ids of users who are online right now (refreshed often by the UI).
  router.get("/online", requireAuth(db), (req, res) => {
    const online = presence ? presence.onlineUserIds().filter((id) => id !== req.user.id) : [];
    return res.json({ online });
  });

  return router;
}

module.exports = { createUsersRouter };
