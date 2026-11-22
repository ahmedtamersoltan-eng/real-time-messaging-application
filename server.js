const http = require("node:http");
const path = require("node:path");

const express = require("express");
const { Server } = require("socket.io");

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const port = Number(process.env.PORT) || 3000;

app.use(express.static(path.join(__dirname, "public")));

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

server.listen(port, () => {
  console.log(`Server listening at http://localhost:${port}`);
});
