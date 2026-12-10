(function exposeRestChatClient(root) {
  class RestApiError extends Error {
    constructor(status, code, message) {
      super(message);
      this.name = "RestApiError";
      this.status = status;
      this.code = code;
    }
  }

  class RestChatClient {
    constructor(fetchImpl = globalThis.fetch.bind(globalThis), baseUrl = "/api") {
      this.fetch = fetchImpl;
      this.baseUrl = baseUrl;
    }

    async request(path, { method = "GET", body, signal } = {}) {
      const options = {
        method,
        credentials: "same-origin",
        headers: {}
      };

      if (body !== undefined) {
        options.headers["content-type"] = "application/json";
        options.body = JSON.stringify(body);
      }
      if (signal) {
        options.signal = signal;
      }

      const response = await this.fetch(`${this.baseUrl}${path}`, options);
      let payload = null;

      if (response.status !== 204) {
        const contentType = response.headers.get("content-type") || "";
        if (!contentType.includes("application/json")) {
          throw new RestApiError(
            response.status,
            "INVALID_RESPONSE",
            `The server returned an unexpected response (${response.status}).`
          );
        }
        payload = await response.json();
      }

      if (!response.ok) {
        const error = payload && payload.error;
        throw new RestApiError(
          response.status,
          error?.code || "REQUEST_FAILED",
          error?.message || `Request failed (${response.status}).`
        );
      }

      return payload;
    }

    register(username, password) {
      return this.request("/auth/register", {
        method: "POST",
        body: { username, password }
      });
    }

    login(username, password) {
      return this.request("/auth/login", {
        method: "POST",
        body: { username, password }
      });
    }

    logout() {
      return this.request("/auth/logout", { method: "POST" });
    }

    currentUser() {
      return this.request("/auth/me");
    }

    listUsers() {
      return this.request("/users");
    }

    onlineUsers() {
      return this.request("/users/online");
    }

    acknowledge(messageId) {
      return this.request(`/messages/${encodeURIComponent(messageId)}/ack`, { method: "POST" });
    }

    listGroups() {
      return this.request("/groups");
    }

    createGroup(name) {
      return this.request("/groups", { method: "POST", body: { name } });
    }

    groupMembers(groupId) {
      return this.request(`/groups/${encodeURIComponent(groupId)}/members`);
    }

    addGroupMember(groupId, userId) {
      return this.request(`/groups/${encodeURIComponent(groupId)}/members`, {
        method: "POST",
        body: { userId }
      });
    }

    leaveGroup(groupId) {
      return this.request(`/groups/${encodeURIComponent(groupId)}/members/me`, {
        method: "DELETE"
      });
    }

    sendMessage(message) {
      return this.request("/messages", { method: "POST", body: message });
    }

    history({ with: userId, groupId, after = 0, limit = 50 }) {
      const query = new URLSearchParams({ after: String(after), limit: String(limit) });
      if (userId) {
        query.set("with", userId);
      }
      if (groupId) {
        query.set("groupId", groupId);
      }
      return this.request(`/messages?${query}`);
    }

    poll(after, { timeoutMs = 25000, signal } = {}) {
      const query = new URLSearchParams({
        after: String(after),
        timeoutMs: String(timeoutMs)
      });
      return this.request(`/messages/poll?${query}`, { signal });
    }

    createMessageId() {
      const bytes = new Uint8Array(16);
      globalThis.crypto.getRandomValues(bytes);
      bytes[6] = (bytes[6] & 0x0f) | 0x40;
      bytes[8] = (bytes[8] & 0x3f) | 0x80;

      const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    }
  }

  RestChatClient.RestApiError = RestApiError;
  root.RestChatClient = RestChatClient;

  if (typeof module === "object" && module.exports) {
    module.exports = RestChatClient;
  }
})(globalThis);
