const { clearSessionCookie, hashSessionToken, SESSION_COOKIE_NAME } = require("../auth/session");

function requireAuth(db) {
  const findSession = db.prepare(`
    SELECT users.id, users.username
    FROM sessions
    JOIN users ON users.id = sessions.user_id
    WHERE sessions.token_hash = ? AND sessions.expires_at > ?
  `);

  return (req, res, next) => {
    const token = req.cookies[SESSION_COOKIE_NAME];
    if (!token) {
      return res.status(401).json({
        error: { code: "AUTH_REQUIRED", message: "Please log in to continue." }
      });
    }

    const user = findSession.get(hashSessionToken(token), Date.now());
    if (!user) {
      clearSessionCookie(res);
      return res.status(401).json({
        error: { code: "INVALID_SESSION", message: "Your session is invalid or expired." }
      });
    }

    req.user = { id: user.id, username: user.username };
    return next();
  };
}

module.exports = { requireAuth };