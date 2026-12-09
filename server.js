const http = require("node:http");
const path = require("node:path");

const cookieParser = require("cookie-parser");
const express = require("express");
const { Server } = require("socket.io");
const { createDatabase } = require("./server/db/database");
const { createAuthRouter } = require("./server/routes/auth");
const { createMessagesRouter } = require("./server/routes/messages");

const app = express();
const server = http.createServer(app);
const io = new Server(server);
const db = createDatabase();

const port = Number(process.env.PORT) || 3000;
const { createGroupsRouter } = require("./server/groups/group-routes");
const { createUsersRouter } = require("./server/routes/users");

app.locals.db = db;
app.use(express.json({ limit: "10kb" }));
app.use(cookieParser());
app.use("/api/auth", createAuthRouter(db));
app.use("/api/messages", createMessagesRouter(db));
app.use("/api/groups", createGroupsRouter(db));
app.use("/api/users", createUsersRouter(db));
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

io.on("connection", (socket) => {
  socket.on("chat:message", (message) => {
    if (typeof message !== "string" || !message.trim()) {
      return;
    }

    io.emit("chat:message", {
      id: `${socket.id}-${Date.now()}`,
      text: message.trim(),
      sentAt: new Date().toISOString()
    });
  });
});

server.on("close", () => {
  db.close();
});

server.listen(port, () => {
  console.log(`Server listening at http://localhost:${port}`);
});
