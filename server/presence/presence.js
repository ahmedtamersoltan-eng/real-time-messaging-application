const { hashSessionToken, SESSION_COOKIE_NAME } = require("../auth/session");

// How long a user still counts as online after their last request.
const ONLINE_WINDOW_MS = 10000;

function createPresence({ now = Date.now } = {}) {
  // userId -> { openPolls, sockets, lastSeen }
  const users = new Map();

  function entry(userId) {
    let user = users.get(userId);
    if (!user) {
      user = { openPolls: 0, sockets: 0, lastSeen: 0 };
      users.set(userId, user);
    }
    return user;
  }

  function isOnline(userId) {
    const user = users.get(userId);
    return Boolean(user) && (user.openPolls > 0 || user.sockets > 0 || now() - user.lastSeen <= ONLINE_WINDOW_MS);
  }

  return {
    seen(userId) {
      entry(userId).lastSeen = now();
    },

    pollStarted(userId) {
      const user = entry(userId);
      user.openPolls += 1;
      user.lastSeen = now();
    },

    pollEnded(userId) {
      const user = users.get(userId);
      if (user) {
        user.openPolls = Math.max(0, user.openPolls - 1);
        user.lastSeen = now();
      }
    },

    // For the WebSocket server: call these when a logged-in socket connects or disconnects.
    socketConnected(userId) {
      const user = entry(userId);
      user.sockets += 1;
      user.lastSeen = now();
    },

    socketDisconnected(userId) {
      const user = users.get(userId);
      if (user) {
        user.sockets = Math.max(0, user.sockets - 1);
        // Last socket closed and no long poll open: offline straight away.
        if (user.sockets === 0 && user.openPolls === 0) {
          user.lastSeen = 0;
        }
      }
    },

    loggedOut(userId) {
      users.delete(userId);
    },

    isOnline,

    hasSocket(userId) {
      const user = users.get(userId);
      return Boolean(user) && user.sockets > 0;
    },

    onlineUserIds() {
      return [...users.keys()].filter(isOnline);
    }
  };
}

// Marks users as online from their REST requests. A logged-in app always keeps a
// long poll open, so an open poll means the user is online.
function createPresenceMiddleware(presence, db) {
  const findSessionUser = db.prepare(
    "SELECT user_id FROM sessions WHERE token_hash = ? AND expires_at > ?"
  );

  return (req, res, next) => {
    const path = req.originalUrl.split("?")[0];
    const token = req.cookies && req.cookies[SESSION_COOKIE_NAME];
    if (!token || !path.startsWith("/api/")) {
      return next();
    }
    const session = findSessionUser.get(hashSessionToken(token), Date.now());
    if (!session) {
      return next();
    }
    const userId = session.user_id;

    if (req.method === "POST" && path === "/api/auth/logout") {
      presence.loggedOut(userId);
      return next();
    }

    presence.seen(userId);
    if (req.method === "GET" && path === "/api/messages/poll") {
      presence.pollStarted(userId);
      let ended = false;
      const end = () => {
        if (!ended) {
          ended = true;
          presence.pollEnded(userId);
        }
      };
      res.on("finish", end);
      res.on("close", end);
    }
    return next();
  };
}

module.exports = { createPresence, createPresenceMiddleware, ONLINE_WINDOW_MS };
