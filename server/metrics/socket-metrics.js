const sizeOf = (value) => Buffer.byteLength(JSON.stringify(value) ?? "");

// Fills the WebSocket column of the dashboard: connections, messages, bytes and send time.
// Bytes are counted from what really goes through each socket (the message data).
function attachSocketMetrics(io, metrics, { now = Date.now } = {}) {
  io.on("connection", (socket) => {
    metrics.connectionOpened("ws");
    socket.on("disconnect", () => metrics.connectionClosed("ws"));

    // Everything the server sends to this socket.
    socket.onAnyOutgoing((event, ...args) => {
      metrics.recordBytes("ws", 0, sizeOf([event, ...args]));
    });

    socket.use((packet, next) => {
      const ack = packet[packet.length - 1];
      const data = typeof ack === "function" ? packet.slice(0, -1) : packet;
      metrics.recordBytes("ws", sizeOf(data), 0);

      // Time each message:send from arrival until the server answers it.
      if (packet[0] === "message:send" && typeof ack === "function") {
        const startedAt = now();
        packet[packet.length - 1] = (response) => {
          metrics.recordBytes("ws", 0, sizeOf([response]));
          if (response && response.ok) {
            if (!response.duplicate) {
              metrics.recordMessage("ws");
            }
            metrics.recordLatency("ws", "send", now() - startedAt);
          }
          ack(response);
        };
      }
      next();
    });
  });
}

module.exports = { attachSocketMetrics };
