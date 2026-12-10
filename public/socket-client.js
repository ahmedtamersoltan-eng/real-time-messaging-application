(function exposeSocketChatClient(root) {
  class SocketChatClient {
    constructor(ioImpl = root.io) {
      this.io = ioImpl;
      this.socket = null;
      this.messageHandlers = [];
      this.presenceHandlers = [];
      this.statusHandlers = [];
    }

    connect() {
      if (this.socket) {
        return this.socket;
      }

      this.socket = this.io();

      this.socket.on("connect", () => {
        this.notify(this.statusHandlers, { connected: true });
      });
      this.socket.on("disconnect", (reason) => {
        this.notify(this.statusHandlers, { connected: false, reason });
      });
      this.socket.on("connect_error", (error) => {
        this.notify(this.statusHandlers, { connected: false, reason: error.message });
      });
      this.socket.on("message:new", (message) => {
        this.notify(this.messageHandlers, message);
      });
      this.socket.on("presence", (event) => {
        this.notify(this.presenceHandlers, event);
      });
            this.socket.on("presence:list", ({ users }) => {
        for (const user of users) {
          this.notify(this.presenceHandlers, { ...user, online: true });
        }
      });

      return this.socket;
    }

    notify(handlers, value) {
      for (const handler of handlers) {
        handler(value);
      }
    }

    sendMessage(message, { timeoutMs = 10000 } = {}) {
      return new Promise((resolve, reject) => {
        if (!this.socket) {
          reject(new Error("Call connect() before sending."));
          return;
        }

        this.socket.timeout(timeoutMs).emit("message:send", message, (error, response) => {
          if (error) {
            reject(new Error("The server did not answer in time."));
            return;
          }
          if (!response.ok) {
            const failure = new Error(response.error.message);
            failure.code = response.error.code;
            reject(failure);
            return;
          }
          resolve(response);
        });
      });
    }

    onMessage(handler) {
      this.messageHandlers.push(handler);
    }

    onPresence(handler) {
      this.presenceHandlers.push(handler);
    }

    onStatus(handler) {
      this.statusHandlers.push(handler);
    }

    disconnect() {
      if (this.socket) {
        this.socket.disconnect();
        this.socket = null;
      }
    }

    createMessageId() {
      return root.RestChatClient.prototype.createMessageId();
    }
  }

  root.SocketChatClient = SocketChatClient;

  if (typeof module === "object" && module.exports) {
    module.exports = SocketChatClient;
  }
})(globalThis);