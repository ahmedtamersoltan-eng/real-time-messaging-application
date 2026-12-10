const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const cookieParser = require("cookie-parser");
const express = require("express");
const { Server } = require("socket.io");
const { createDatabase } = require("./server/db/database");
const { createMessageStore } = require("./server/messages/message-store");
const { setupSocketProtocol } = require("./server/protocols/socket");
const { createAuthRouter } = require("./server/routes/auth");
const { createMessagesRouter } = require("./server/routes/messages");

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  pingInterval: 10000,
  pingTimeout: 5000
});
const db = createDatabase();
const store = createMessageStore(db);

const port = Number(process.env.PORT) || 3000;
const { createGroupsRouter } = require("./server/groups/group-routes");
const { createUsersRouter } = require("./server/routes/users");
const { createPresence, createPresenceMiddleware } = require("./server/presence/presence");
const { metrics, createHttpMetrics, createMetricsRouter, attachSocketMetrics } = require("./server/metrics");

app.locals.db = db;
// Who is online. The WebSocket server can use app.locals.presence too.
const presence = createPresence();
app.locals.presence = presence;
app.use(express.json({ limit: "10kb" }));
app.use(cookieParser());
app.use(createPresenceMiddleware(presence, db));
// Measures every /api request for the dashboard (must come before the routes).
const httpMetrics = createHttpMetrics(metrics, db, {
  deliveredOver: (userId) => (presence.hasSocket(userId) ? "ws" : "rest")
});
app.use(httpMetrics.middleware);
app.use("/api/metrics", createMetricsRouter(metrics, httpMetrics));
app.use("/api/auth", createAuthRouter(db));
app.use("/api/messages", createMessagesRouter(db));
app.use("/api/groups", createGroupsRouter(db));
app.use("/api/users", createUsersRouter(db, presence));
app.use(express.static(path.join(__dirname, "public")));

app.use((error, req, res, next) => {
  if (res.headersSent) {
    return next(error);
  }

  if (error.type === "entity.parse.failed") {
    return res.status(400).json({
      error: { code: "INVALID_JSON", message: "Request body must contain valid JSON." }
    });
  }

  console.error(error);
  return res.status(500).json({
    error: { code: "INTERNAL_ERROR", message: "An unexpected server error occurred." }
  });
});

const socketProtocol = setupSocketProtocol(io, db, store);
app.locals.socketProtocol = socketProtocol;

// WebSocket users count as online while their socket is connected.
io.on("connection", (socket) => {
  const userId = socket.data.user.id;
  presence.socketConnected(userId);
  socket.on("disconnect", () => presence.socketDisconnected(userId));
});
attachSocketMetrics(io, metrics);

server.on("close", () => {
  store.close();
  db.close();
});

server.listen(port, "0.0.0.0", () => {
  console.log(`Server listening at http://localhost:${port}`);
  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const address of addresses) {
      if (address.family === "IPv4" && !address.internal) {
        console.log(`On your Wi-Fi, open http://${address.address}:${port}`);
      }
    }
  }
});