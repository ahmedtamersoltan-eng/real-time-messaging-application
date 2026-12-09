const cookieParser = require("cookie-parser");

const { hashSessionToken, SESSION_COOKIE_NAME } = require("../auth/session");
const { encodeMessage } = require("../../shared/message");

function setupSocketProtocol(io, db, store) {
  const findSession = db.prepare(`
    SELECT users.id, users.username
    FROM sessions
    JOIN users ON users.id = sessions.user_id
    WHERE sessions.token_hash = ? AND sessions.expires_at > ?
  `);

  io.engine.use(cookieParser());

  io.use((socket, next) => {
    const token = socket.request.cookies?.[SESSION_COOKIE_NAME];
    const user = token ? findSession.get(hashSessionToken(token), Date.now()) : null;

    if (!user) {
      return next(new Error("AUTH_REQUIRED"));
    }

    socket.data.user = { id: user.id, username: user.username };
    return next();
  });

  const onlineUsers = new Map();
  const usernames = new Map();
  const metrics = { messagesIn: 0, messagesOut: 0, bytesIn: 0, bytesOut: 0 };

  io.on("connection", (socket) => {
    const { id: userId, username } = socket.data.user;
    socket.join(`user:${userId}`);

    const openConnections = onlineUsers.get(userId) || 0;
    onlineUsers.set(userId, openConnections + 1);
    usernames.set(userId, username);
    if (openConnections === 0) {
      socket.broadcast.emit("presence", { userId, username, online: true });
    }
    const users = [...usernames].map(([id, name]) => ({ userId: id, username: name }));
    socket.emit("presence:list", { users });

    socket.on("message:send", (input, ack) => handleSend(socket, input, ack));

    socket.on("disconnect", () => {
      const remaining = (onlineUsers.get(userId) || 1) - 1;
      if (remaining > 0) {
        onlineUsers.set(userId, remaining);
        return;
      }
      onlineUsers.delete(userId);
      usernames.delete(userId);
      io.emit("presence", { userId, username, online: false });
    });
  });

  function sizeOf(value) {
    return Buffer.byteLength(JSON.stringify(value) ?? "");
  }

  function handleSend(socket, input, ack) {
    const reply = typeof ack === "function" ? ack : () => {};

    try {
      metrics.messagesIn += 1;
      metrics.bytesIn += sizeOf(input);

      const result = store.sendMessage(socket.data.user.id, input);
      if (result.error) {
        return reply({
          ok: false,
          error: { code: result.error.code, message: result.error.message }
        });
      }

      return reply({
        ok: true,
        message: encodeMessage(result.message),
        duplicate: result.duplicate
      });
    } catch (error) {
      console.error("message:send failed:", error);
      return reply({
        ok: false,
        error: { code: "INTERNAL_ERROR", message: "The message could not be sent." }
      });
    }
  }

  store.events.on("message:created", ({ message, recipientIds }) => {
    const payload = encodeMessage(message);
    const bytes = sizeOf(payload);
    for (const recipientId of recipientIds) {
      io.to(`user:${recipientId}`).emit("message:new", payload);
      metrics.messagesOut += 1;
      metrics.bytesOut += bytes;
    }
  });

  function getMetrics() {
    return {
      activeConnections: io.of("/").sockets.size,
      onlineUsers: onlineUsers.size,
      ...metrics,
      timestamp: Date.now()
    };
  }

  return { getMetrics };
}

module.exports = { setupSocketProtocol };