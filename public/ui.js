(function startUi() {
  "use strict";

  const api = new RestChatClient();

  // Same rules as the server, checked here for instant feedback.
  const USERNAME_PATTERN = /^[a-zA-Z0-9_]{3,30}$/;
  const MIN_PASSWORD_LENGTH = 8;
  const MAX_PASSWORD_LENGTH = 128;

  const POLL_RETRY_DELAYS_MS = [1000, 2000, 5000, 10000];
  const STATUS_REFRESH_MS = 4000;
  const LIST_REFRESH_MS = 30000;
  const ONLINE_REFRESH_MS = 5000;
  const PROTOCOL_KEY = "chat:protocol";

  const ERROR_MESSAGES = {
    INVALID_CREDENTIALS: "Wrong username or password.",
    USERNAME_TAKEN: "That username is already taken.",
    INVALID_USERNAME: "Username must be 3–30 letters, numbers or underscores.",
    INVALID_PASSWORD: "Password must be 8–128 characters.",
    INVALID_GROUP_NAME: "Group name must be 1–80 characters.",
    NOT_GROUP_CREATOR: "Only the group creator can add members.",
    ALREADY_GROUP_MEMBER: "That person is already in the group.",
    LAST_GROUP_MEMBER: "You're the only member. Add someone before leaving.",
    NOT_GROUP_MEMBER: "You're not a member of this group anymore."
  };

  // A message status never goes backwards (except failed -> retry).
  const STATUS_RANK = { failed: 0, pending: 1, sent: 2, delivered: 3 };

  const state = {
    user: null,
    authMode: "login",
    busy: false,

    conversations: new Map(),
    usernames: new Map(),
    online: new Set(),
    protocol: "rest", // "rest" (long polling) or "ws" (WebSocket)
    receiveGen: 0, // changes whenever receiving restarts, so old loops stop
    activeKey: null,
    listKind: "users",

    cursor: 0,
    session: 0,
    pollAbort: null,
    timers: [],
    sending: new Set(),
    acked: new Set()
  };

  const el = {
    loadingScreen: document.querySelector("#loading-screen"),
    authScreen: document.querySelector("#auth-screen"),
    appScreen: document.querySelector("#app-screen"),
    authTabs: document.querySelectorAll("#auth-screen .tab"),
    authForm: document.querySelector("#auth-form"),
    username: document.querySelector("#username"),
    password: document.querySelector("#password"),
    confirmPassword: document.querySelector("#confirm-password"),
    authMessage: document.querySelector("#auth-message"),
    authSubmit: document.querySelector("#auth-submit"),
    registerOnly: document.querySelectorAll("[data-only='register']"),
    meName: document.querySelector("#me-name"),
    meAvatar: document.querySelector("#me-avatar"),
    connection: document.querySelector("#connection-status"),
    logoutButton: document.querySelector("#logout-button"),
    protocolSelect: document.querySelector("#protocol-select"),
    layout: document.querySelector(".layout"),
    listTabs: document.querySelectorAll(".sidebar .tab"),
    conversationList: document.querySelector("#conversation-list"),
    chatEmpty: document.querySelector("#chat-empty"),
    chatView: document.querySelector("#chat-view"),
    chatTitle: document.querySelector("#chat-title"),
    chatAvatar: document.querySelector("#chat-avatar"),
    backButton: document.querySelector("#back-button"),
    messageList: document.querySelector("#message-list"),
    composer: document.querySelector("#composer"),
    composerInput: document.querySelector("#composer-input"),
    chatSubtitle: document.querySelector("#chat-subtitle"),
    tabCounts: document.querySelectorAll(".tab-count"),
    newGroupButton: document.querySelector("#new-group-button"),
    groupInfoButton: document.querySelector("#group-info-button"),
    createGroupDialog: document.querySelector("#create-group-dialog"),
    createGroupForm: document.querySelector("#create-group-form"),
    groupName: document.querySelector("#group-name"),
    createGroupPeople: document.querySelector("#create-group-people"),
    createGroupMessage: document.querySelector("#create-group-message"),
    createGroupSubmit: document.querySelector("#create-group-submit"),
    groupInfoDialog: document.querySelector("#group-info-dialog"),
    groupInfoTitle: document.querySelector("#group-info-title"),
    groupInfoMembers: document.querySelector("#group-info-members"),
    addMemberForm: document.querySelector("#add-member-form"),
    addMemberSelect: document.querySelector("#add-member-select"),
    groupInfoMessage: document.querySelector("#group-info-message"),
    leaveGroupButton: document.querySelector("#leave-group-button")
  };

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function formatTime(timestamp) {
    return new Date(timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  }

  function nameOf(userId) {
    if (userId === state.user.id) {
      return "You";
    }
    return state.usernames.get(userId) || "Someone";
  }

  function initial(name) {
    return (name || "?").charAt(0).toUpperCase();
  }

  function describeError(error) {
    if (error && ERROR_MESSAGES[error.code]) {
      return ERROR_MESSAGES[error.code];
    }

    if (error instanceof TypeError) {
      return "Can't reach the server. Check that you're on the same Wi-Fi.";
    }
    return (error && error.message) || "Something went wrong. Please try again.";
  }

  const storage = {
    get(key) {
      try {
        return localStorage.getItem(key);
      } catch {
        return null;
      }
    },
    set(key, value) {
      try {
        localStorage.setItem(key, value);
      } catch {
      }
    }
  };
  const cursorKey = () => `chat:cursor:${state.user.id}`;
  // Store messages that have not been delivered yet.
const outboxKey = () => `chat:outbox:${state.user.id}`;

function readOutbox() {
  try {
    const saved = storage.get(outboxKey());
    const queue = JSON.parse(saved || "[]");
    return Array.isArray(queue) ? queue : [];
  } catch (error) {
    console.error("[Outbox] Could not read queue:", error);
    return [];
  }
}

function saveOutbox(queue) {
  storage.set(outboxKey(), JSON.stringify(queue));
  return true;
}

function addToOutbox(message) {
  const queue = readOutbox();

  if (!queue.some((item) => item.id === message.id)) {
    queue.push({
      id: message.id,
      senderId: message.senderId,
      recipientId: message.recipientId,
      groupId: message.groupId,
      body: message.body,
      createdAt: message.createdAt
    });
  }

  return saveOutbox(queue);
}

function removeFromOutbox(messageId) {
  const queue = readOutbox().filter((item) => item.id !== messageId);
  return saveOutbox(queue);
}
function restoreOutboxForConversation(conversation) {
  const queue = readOutbox();
  console.log("[DEBUG] Restoring outbox:", {
  currentUser: state.user?.id,
  conversationId: conversation.id,
  conversationKind: conversation.kind,
  queue
});

  for (const item of queue) {
    const belongsToConversation = item.groupId
      ? conversation.kind === "group" &&
        String(item.groupId) === String(conversation.id)
      : conversation.kind === "user" &&
        String(item.recipientId) === String(conversation.id);

    if (!belongsToConversation) {
      continue;
    }

    mergeMessage(conversation, {
      ...item,
      status: "failed",
      error: "Message not sent yet. Waiting to retry."
    });
  }
}
  // SCREENS
  function showScreen(name) {
    el.loadingScreen.hidden = name !== "loading";
    el.authScreen.hidden = name !== "auth";
    el.appScreen.hidden = name !== "app";
  }

  function enterApp(user) {
    state.user = user;
    state.session += 1;
    state.conversations.clear();
    state.activeKey = null;
    state.cursor = 0;
    state.listKind = "users";
    state.acked.clear();
    state.usernames.clear();
    state.online.clear();

    el.meName.textContent = user.username;
    el.meAvatar.textContent = initial(user.username);
    showChat(null);
    showScreen("app");

    loadUsers();
    loadGroups();
    loadOnline();
    startBackgroundWork();
  }

  function leaveApp(message = "") {
    stopBackgroundWork();
    closeDialogs();
    state.user = null;
    state.conversations.clear();
    state.activeKey = null;

    el.authForm.reset();
    setAuthMode("login");
    setAuthMessage(message, "info");
    showScreen("auth");
    el.username.focus();
  }

  // LOGIN AND REGISTER
  function setAuthMode(mode) {
    state.authMode = mode;
    const isRegister = mode === "register";

    el.authTabs.forEach((tab) => {
      const active = tab.dataset.mode === mode;
      tab.classList.toggle("active", active);
      tab.setAttribute("aria-selected", String(active));
    });
    el.registerOnly.forEach((node) => {
      node.hidden = !isRegister;
    });

    el.authSubmit.textContent = isRegister ? "Create account" : "Log in";
    el.password.autocomplete = isRegister ? "new-password" : "current-password";
    setAuthMessage("");
  }

  function setAuthMessage(text, type = "error") {
    // textContent (not innerHTML) so text can never inject HTML.
    el.authMessage.textContent = text;
    el.authMessage.dataset.type = type;
  }

  function setBusy(busy) {
    state.busy = busy;
    el.authSubmit.disabled = busy;
    el.authSubmit.textContent = busy
      ? "Please wait…"
      : state.authMode === "register"
        ? "Create account"
        : "Log in";
  }

  function validateAuthForm(username, password, confirmPassword) {
    if (!username || !password) {
      return "Please enter a username and password.";
    }
    if (state.authMode === "register") {
      if (!USERNAME_PATTERN.test(username)) {
        return ERROR_MESSAGES.INVALID_USERNAME;
      }
      if (password.length < MIN_PASSWORD_LENGTH || password.length > MAX_PASSWORD_LENGTH) {
        return ERROR_MESSAGES.INVALID_PASSWORD;
      }
      if (password !== confirmPassword) {
        return "The two passwords don't match.";
      }
    }
    return "";
  }

  async function handleAuthSubmit(event) {
    event.preventDefault();
    if (state.busy) {
      return;
    }

    const username = el.username.value.trim();
    const password = el.password.value;
    const problem = validateAuthForm(username, password, el.confirmPassword.value);
    if (problem) {
      setAuthMessage(problem);
      return;
    }

    setBusy(true);
    setAuthMessage("");
    try {
      if (state.authMode === "register") {
        // Registering does not log in, so we log in right after.
        await api.register(username, password);
      }
      const { user } = await api.login(username, password);
      enterApp(user);
    } catch (error) {
      setAuthMessage(describeError(error));
    } finally {
      setBusy(false);
    }
  }

  async function handleLogout() {
    el.logoutButton.disabled = true;
    stopBackgroundWork();
    try {
      await api.logout();
    } catch (error) {
      console.warn("Logout request failed:", error);
    } finally {
      el.logoutButton.disabled = false;
      leaveApp("You have logged out.");
    }
  }

  // CONVERSATIONS (one chat log per person or group)
  function getOrCreateConversation(kind, id, title) {
    const key = `${kind}:${id}`;
    let conversation = state.conversations.get(key);
    if (!conversation) {
      conversation = {
        key,
        kind,
        id,
        title,
        messages: [],
        byId: new Map(),
        loaded: false,
        unread: 0,
        lastAt: 0
      };
      state.conversations.set(key, conversation);
    } else if (title) {
      conversation.title = title;
    }
    return conversation;
  }

  function conversationKeyFor(message) {
    if (message.groupId) {
      return `group:${message.groupId}`;
    }
    const otherUserId = message.senderId === state.user.id ? message.recipientId : message.senderId;
    return `user:${otherUserId}`;
  }

  // Adds or updates a message. Matching by id keeps duplicates out.
  function mergeMessage(conversation, incoming) {
    const existing = conversation.byId.get(incoming.id);
    if (existing) {
      if (incoming.cursor !== undefined) {
        existing.cursor = incoming.cursor;
      }
      if (incoming.createdAt) {
        existing.createdAt = incoming.createdAt;
      }

      if (
        existing.status === "failed" ||
        STATUS_RANK[incoming.status] > STATUS_RANK[existing.status]
      ) {
        existing.status = incoming.status;
      }
      return existing;
    }

    const message = { ...incoming };
    conversation.byId.set(message.id, message);
    conversation.messages.push(message);

    conversation.messages.sort(
      (a, b) => (a.cursor ?? Infinity) - (b.cursor ?? Infinity) || a.createdAt - b.createdAt
    );
    conversation.lastAt = Math.max(conversation.lastAt, message.createdAt || 0);
    return message;
  }

  function fromServer(message) {
    return {
      id: message.id,
      cursor: message.cursor,
      senderId: message.senderId,
      recipientId: message.recipientId,
      groupId: message.groupId,
      body: message.body,
      createdAt: message.createdAt,
      status: message.deliveryStatus || "sent"
    };
  }

  async function loadUsers() {
    const session = state.session;
    try {
      const { users } = await api.listUsers();
      if (session !== state.session) {
        return;
      }
      for (const user of users) {
        state.usernames.set(user.id, user.username);
        setOnline(user.id, user.online, false);
        getOrCreateConversation("user", user.id, user.username);
      }
      if (state.activeKey) {
        renderIfActive(state.conversations.get(state.activeKey));
      }
      renderConversationList();
    } catch (error) {
      if (error.status === 401) {
        leaveApp("Your session expired. Please log in again.");
        return;
      }
      if (session === state.session && state.listKind === "users" && !state.conversations.size) {
        renderListMessage(`Couldn't load people. ${describeError(error)}`);
      }
    }
  }

  async function loadGroups() {
    const session = state.session;
    try {
      const { groups } = await api.listGroups();
      if (session !== state.session) {
        return;
      }
      const current = new Set();
      for (const group of groups) {
        const conversation = getOrCreateConversation("group", group.id, group.name);
        conversation.createdBy = group.createdBy;
        conversation.memberCount = group.memberCount;
        current.add(conversation.key);
      }

      for (const conversation of [...state.conversations.values()]) {
        if (conversation.kind === "group" && !current.has(conversation.key)) {
          removeConversation(conversation.key);
        }
      }
      if (state.activeKey) {
        showChat(state.conversations.get(state.activeKey));
      }
      renderConversationList();
    } catch (error) {
      if (error.status === 401) {
        leaveApp("Your session expired. Please log in again.");
      } else if (session === state.session && state.listKind === "groups") {
        renderListMessage(`Couldn't load groups. ${describeError(error)}`);
      }
    }
  }

  // ONLINE / OFFLINE
  async function loadOnline() {
    const session = state.session;
    try {
      const { online } = await api.onlineUsers();
      if (session !== state.session) {
        return;
      }
      state.online = new Set(online);
      // Someone online we haven't seen yet (just registered): load the list now.
      if (online.some((id) => !state.usernames.has(id))) {
        loadUsers();
      }
      renderPresence();
    } catch {
      // try again on the next refresh
    }
  }

  // Also the place for WebSocket presence events: setOnline(userId, true/false).
  function setOnline(userId, online, render = true) {
    if (online) {
      state.online.add(userId);
    } else {
      state.online.delete(userId);
    }
    if (render) {
      renderPresence();
    }
  }

  function renderPresence() {
    renderConversationList();
    const active = state.conversations.get(state.activeKey);
    if (active && active.kind === "user") {
      showChat(active);
    }
  }

  function removeConversation(key) {
    state.conversations.delete(key);
    if (state.activeKey === key) {
      closeConversation();
    }
  }

  // Loads the full history of a chat, page by page.
  async function loadHistory(conversation) {
    const query = conversation.kind === "user" ? { with: conversation.id } : { groupId: conversation.id };
    let after = 0;
    let hasMore = true;

    while (hasMore) {
      const page = await api.history({ ...query, after, limit: 100 });
      page.messages.forEach((message) => {
        mergeMessage(conversation, fromServer(message));
        acknowledge(message);
      });
      after = page.nextCursor;
      hasMore = page.hasMore;
    }
    conversation.loaded = true;
  }

  async function openConversation(key) {
    const conversation = state.conversations.get(key);
    if (!conversation) {
      return;
    }
    state.activeKey = key;
    conversation.unread = 0;
    el.composerInput.value = "";
    showChat(conversation);
    renderConversationList();

    if (!conversation.loaded) {
      renderMessages(conversation, "Loading messages…");
      try {
        await loadHistory(conversation);
      } catch (error) {
        if (state.activeKey === key) {
          renderMessages(conversation, `Couldn't load messages. ${describeError(error)}`);
        }
        return;
      }
    }
       restoreOutboxForConversation(conversation);

    if (state.activeKey === key) {
      renderMessages(conversation);
    }
    renderConversationList();
  }

  function closeConversation() {
    state.activeKey = null;
    showChat(null);
    renderConversationList();
  }

  // SENDING
  async function handleSend(event) {
    event.preventDefault();
    const conversation = state.conversations.get(state.activeKey);
    const body = el.composerInput.value.trim();
    if (!conversation || !body) {
      return;
    }

    const message = mergeMessage(conversation, {
      // The id is made once and reused on every retry, so the server never saves it twice.
      id: api.createMessageId(),
      senderId: state.user.id,
      recipientId: conversation.kind === "user" ? conversation.id : null,
      groupId: conversation.kind === "group" ? conversation.id : null,
      body,
      createdAt: Date.now(),
      status: "pending"
    });
    el.composerInput.value = "";
    el.composerInput.focus();
    renderMessages(conversation);
    renderConversationList();

    await deliver(conversation, message);
  }

  
async function deliver(conversation, message) {
  if (state.sending.has(message.id)) {
    return;
  }

  state.sending.add(message.id);

  try {
    // Save locally before attempting network delivery.
    if (!addToOutbox(message)) {
      message.status = "failed";
      message.error = "Could not save message locally.";
      renderIfActive(conversation);
      return;
    }

    message.status = "pending";
    message.error = "";
    renderIfActive(conversation);

    const payload = {
      id: message.id,
      body: message.body
    };

    if (message.groupId) {
      payload.groupId = message.groupId;
    } else {
      payload.recipientId = message.recipientId;
    }

    const result =
      state.protocol === "ws"
        ? await getSocketClient().sendMessage(payload)
        : await api.sendMessage(payload);

    mergeMessage(conversation, fromServer(result.message));
    removeFromOutbox(message.id);

  } catch (error) {
    if (error.status === 401) {
      leaveApp("Your session expired. Please log in again.");
      return;
    }

    message.status = "failed";
    message.error = describeError(error);

  } finally {
    state.sending.delete(message.id);
    renderIfActive(conversation);
    renderConversationList();
  }
}


  // When the connection comes back, resend failed messages.
  function retryFailedMessages() {
  for (const conversation of state.conversations.values()) {
    restoreOutboxForConversation(conversation);

    for (const message of conversation.messages) {
      if (message.status === "failed") {
        deliver(conversation, message);
      }
    }
  }
}

  // RECEIVING (long polling)
  function startBackgroundWork() {
    startReceiving();
    state.timers.push(setInterval(refreshOpenChatStatuses, STATUS_REFRESH_MS));
    state.timers.push(setInterval(loadUsers, LIST_REFRESH_MS));
    state.timers.push(setInterval(loadGroups, LIST_REFRESH_MS));
    state.timers.push(setInterval(loadOnline, ONLINE_REFRESH_MS));
  }

  function stopBackgroundWork() {
    state.session += 1;
    stopReceiving();
    state.timers.forEach(clearInterval);
    state.timers = [];
  }

  // Start from the last saved position so missed messages show as unread.
  async function findStartCursor(session) {
    const saved = Number(storage.get(cursorKey()));
    if (Number.isSafeInteger(saved) && saved > 0) {
      return saved;
    }
    let cursor = 0;
    let hasMore = true;
    while (hasMore && session === state.session) {
      const page = await api.poll(cursor, { timeoutMs: 0 });
      cursor = page.nextCursor;
      hasMore = page.hasMore;
    }
    return cursor;
  }

  // Keeps one request open; the server answers when a message arrives, then we ask again.
  async function pollLoop(session, gen) {
    const current = () => session === state.session && gen === state.receiveGen;
    let failures = 0;
    let needStartCursor = true;

    while (current()) {
      try {
        if (needStartCursor) {
          state.cursor = await findStartCursor(session);
          needStartCursor = false;
          setConnection(true);
        }

        state.pollAbort = new AbortController();
        // After a failure, ask once without waiting so we know straight away that we're back.
        const options = failures
          ? { signal: state.pollAbort.signal, timeoutMs: 0 }
          : { signal: state.pollAbort.signal };
        const result = await api.poll(state.cursor, options);
        if (!current()) {
          return;
        }

        result.messages.forEach((message) => receive(fromServer(message)));
        state.cursor = result.nextCursor;
        storage.set(cursorKey(), String(state.cursor));
        failures = 0;
        setConnection(true);
      } catch (error) {
        if (!current() || error.name === "AbortError") {
          return;
        }
        if (error.status === 401) {
          leaveApp("Your session expired. Please log in again.");
          return;
        }
        setConnection(false);
        const delay = POLL_RETRY_DELAYS_MS[Math.min(failures, POLL_RETRY_DELAYS_MS.length - 1)];
        failures += 1;
        await sleep(delay);
      }
    }
  }

  // PROTOCOL SWITCH: REST (long polling) or WebSocket (Member 1's SocketChatClient)
  let socketClient = null;

  function getSocketClient() {
    if (!socketClient) {
      socketClient = new SocketChatClient();
      socketClient.onMessage((message) => {
        if (state.user && state.protocol === "ws") {
          receive(fromServer(message));
          rememberCursor(message.cursor);
        }
      });
      socketClient.onPresence(({ userId, online }) => {
        if (state.user && userId !== state.user.id) {
          setOnline(userId, online);
          if (online && !state.usernames.has(userId)) {
            loadUsers();
          }
        }
      });
      socketClient.onStatus(({ connected, reason }) => {
        if (!state.user || state.protocol !== "ws") {
          return;
        }
        if (reason === "AUTH_REQUIRED") {
          leaveApp("Your session expired. Please log in again.");
          return;
        }
        setConnection(connected);
        if (connected) {
          catchUp(state.session, state.receiveGen);
        }
      });
    }
    return socketClient;
  }

  function startReceiving() {
    state.receiveGen += 1;
    setConnection(false);
    if (state.protocol === "ws") {
      getSocketClient().connect();
    } else {
      pollLoop(state.session, state.receiveGen);
    }
  }

  function stopReceiving() {
    state.receiveGen += 1;
    if (state.pollAbort) {
      state.pollAbort.abort();
    }
    if (socketClient) {
      socketClient.disconnect();
    }
  }

  function setProtocol(protocol) {
    if (protocol === state.protocol) {
      return;
    }
    state.protocol = protocol;
    storage.set(PROTOCOL_KEY, protocol);
    if (state.user) {
      stopReceiving();
      startReceiving();
    }
  }

  // After the socket (re)connects, fetch anything that arrived while it was down.
  async function catchUp(session, gen) {
    const current = () => session === state.session && gen === state.receiveGen;
    try {
      if (!state.cursor) {
        state.cursor = await findStartCursor(session);
      }
      let hasMore = true;
      while (hasMore && current()) {
        const page = await api.poll(state.cursor, { timeoutMs: 0 });
        if (!current()) {
          return;
        }
        page.messages.forEach((message) => receive(fromServer(message)));
        rememberCursor(page.nextCursor);
        hasMore = page.hasMore;
      }
    } catch (error) {
      if (error.status === 401) {
        leaveApp("Your session expired. Please log in again.");
      }
    }
  }

  function rememberCursor(cursor) {
    if (Number.isSafeInteger(cursor) && cursor > state.cursor) {
      state.cursor = cursor;
      storage.set(cursorKey(), String(cursor));
    }
  }

  function receive(message) {
    const key = conversationKeyFor(message);
    let conversation = state.conversations.get(key);
    if (!conversation) {
      const [kind, id] = key.split(":");
      conversation = getOrCreateConversation(kind, id, kind === "group" ? "New group" : "New user");
      loadUsers();
      if (kind === "group") {
        loadGroups();
      }
    }

    const alreadyHad = conversation.byId.has(message.id);
    mergeMessage(conversation, message);
    acknowledge(message);

    if (key === state.activeKey) {
      renderMessages(conversation);
    } else if (!alreadyHad) {
      conversation.unread += 1;
    }
    renderConversationList();
  }

  // Tells the server the message reached this app (turns the sender's tick into a double tick).
  function acknowledge(message) {
    if (
      message.senderId === state.user.id ||
      (message.deliveryStatus || message.status) === "delivered" ||
      state.acked.has(message.id)
    ) {
      return;
    }
    state.acked.add(message.id);
    api.acknowledge(message.id).catch((error) => {
      state.acked.delete(message.id);
      if (error.status === 401) {
        leaveApp("Your session expired. Please log in again.");
      }
    });
  }

  // Re-checks our sent messages in the open chat so sent can become delivered.
  async function refreshOpenChatStatuses() {
    const conversation = state.conversations.get(state.activeKey);
    if (!conversation || !conversation.loaded) {
      return;
    }
    const waiting = conversation.messages.filter(
      (m) => m.senderId === state.user.id && m.status === "sent" && m.cursor
    );
    if (!waiting.length) {
      return;
    }
    const query = conversation.kind === "user" ? { with: conversation.id } : { groupId: conversation.id };
    try {
      const page = await api.history({ ...query, after: waiting[0].cursor - 1, limit: 100 });
      page.messages.forEach((message) => mergeMessage(conversation, fromServer(message)));
      renderIfActive(conversation);
    } catch {
    }
  }

  function setConnection(connected) {
    el.connection.textContent = connected ? "connected" : "reconnecting…";
    el.connection.classList.toggle("online", connected);
  }

  // DRAWING THE SCREEN
  function showChat(conversation) {
    el.layout.classList.toggle("chat-open", Boolean(conversation));
    el.chatEmpty.hidden = Boolean(conversation);
    el.chatView.hidden = !conversation;
    if (conversation) {
      const isGroup = conversation.kind === "group";
      el.chatTitle.textContent = conversation.title;
      el.chatAvatar.textContent = initial(conversation.title);
      el.chatAvatar.classList.toggle("group", isGroup);
      const online = !isGroup && state.online.has(conversation.id);
      el.chatSubtitle.textContent = isGroup
        ? conversation.memberCount
          ? `${conversation.memberCount} members`
          : ""
        : online
          ? "online"
          : "offline";
      el.chatSubtitle.classList.toggle("online", online);
      el.groupInfoButton.hidden = !isGroup;
    }
  }

  function renderListMessage(text) {
    const item = document.createElement("li");
    item.className = "list-placeholder";
    item.textContent = text;
    el.conversationList.replaceChildren(item);
  }

  function renderConversationList() {
    el.listTabs.forEach((tab) => {
      const active = tab.dataset.list === state.listKind;
      tab.classList.toggle("active", active);
      tab.setAttribute("aria-selected", String(active));
    });

    renderTabCounts();
    const kind = state.listKind === "groups" ? "group" : "user";
    el.newGroupButton.hidden = kind !== "group";

    const conversations = [...state.conversations.values()]
      .filter((c) => c.kind === kind)

      .sort((a, b) => b.lastAt - a.lastAt || a.title.localeCompare(b.title));

    if (!conversations.length) {
      renderListMessage(
        kind === "group"
          ? "You're not in any groups yet. Create one with “+ New group”."
          : "No one else has registered yet."
      );
      return;
    }

    el.conversationList.replaceChildren(...conversations.map(renderConversationItem));
  }

  function renderTabCounts() {
    el.tabCounts.forEach((span) => {
      let total = 0;
      for (const conversation of state.conversations.values()) {
        if (conversation.kind === span.dataset.countFor) {
          total += conversation.unread;
        }
      }
      span.textContent = String(total);
      span.hidden = total === 0;
    });
  }

  function renderConversationItem(conversation) {
    const last = conversation.messages[conversation.messages.length - 1];

    const button = document.createElement("button");
    button.type = "button";
    button.className = "conversation";
    button.classList.toggle("active", conversation.key === state.activeKey);
    button.addEventListener("click", () => openConversation(conversation.key));

    const avatar = document.createElement("span");
    avatar.className = conversation.kind === "group" ? "avatar group" : "avatar";
    avatar.textContent = initial(conversation.title);
    if (conversation.kind === "user") {
      const online = state.online.has(conversation.id);
      const dot = document.createElement("span");
      dot.className = online ? "presence-dot online" : "presence-dot";
      dot.title = online ? "online" : "offline";
      dot.setAttribute("aria-label", dot.title);
      avatar.append(dot);
    }

    const text = document.createElement("span");
    text.className = "conversation-text";
    const name = document.createElement("strong");
    name.textContent = conversation.title;
    const preview = document.createElement("span");
    preview.className = "preview";
    if (!last) {
      preview.textContent =
        conversation.kind === "group" && conversation.memberCount
          ? `${conversation.memberCount} members`
          : "Tap to start chatting";
    } else if (last.senderId === state.user.id) {
      preview.textContent = `You: ${last.body}`;
    } else if (conversation.kind === "group") {
      preview.textContent = `${nameOf(last.senderId)}: ${last.body}`;
    } else {
      preview.textContent = last.body;
    }
    text.append(name, preview);

    const meta = document.createElement("span");
    meta.className = "conversation-meta";
    if (last) {
      const time = document.createElement("span");
      time.className = "time";
      time.textContent = formatTime(last.createdAt);
      meta.append(time);
    }
    if (conversation.unread) {
      const badge = document.createElement("span");
      badge.className = "badge";
      badge.textContent = String(conversation.unread);
      badge.setAttribute("aria-label", `${conversation.unread} unread`);
      meta.append(badge);
    }

    button.append(avatar, text, meta);
    const item = document.createElement("li");
    item.append(button);
    return item;
  }

  function renderIfActive(conversation) {
    if (conversation.key === state.activeKey) {
      renderMessages(conversation);
    }
    renderConversationList();
  }

  const STATUS_ICONS = { pending: "🕓", sent: "✓", delivered: "✓✓", failed: "!" };
  const STATUS_LABELS = {
    pending: "Sending",
    sent: "Sent",
    delivered: "Delivered",
    failed: "Not sent"
  };

  function renderMessages(conversation, notice = "") {
    const list = el.messageList;
    const nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 80;

    if (notice || !conversation.messages.length) {
      const item = document.createElement("li");
      item.className = "list-placeholder";
      item.textContent =
        notice ||
        (conversation.kind === "group"
          ? `No messages in ${conversation.title} yet. Say hi 👋`
          : `Say hi to ${conversation.title} 👋`);
      list.replaceChildren(item);
      return;
    }

    list.replaceChildren(...conversation.messages.map(renderMessage));
    if (nearBottom || conversation.messages.at(-1).senderId === state.user.id) {
      list.scrollTop = list.scrollHeight;
    }
  }

  function renderMessage(message) {
    const mine = message.senderId === state.user.id;
    const item = document.createElement("li");
    item.className = `bubble ${mine ? "mine" : "theirs"}`;
    item.dataset.status = message.status;

    if (message.groupId && !mine) {
      const sender = document.createElement("span");
      sender.className = "sender";
      sender.textContent = nameOf(message.senderId);
      item.append(sender);
    }

    const body = document.createElement("p");
    body.textContent = message.body;

    const meta = document.createElement("span");
    meta.className = "meta";
    meta.textContent = formatTime(message.createdAt);

    if (mine) {
      const status = document.createElement("span");
      status.className = "status-icon";
      status.textContent = STATUS_ICONS[message.status];
      status.title = STATUS_LABELS[message.status];
      status.setAttribute("aria-label", STATUS_LABELS[message.status]);
      meta.append(" ", status);
    }
    item.append(body, meta);

    if (message.status === "failed") {
      const retry = document.createElement("button");
      retry.type = "button";
      retry.className = "retry";
      retry.textContent = `${message.error || "Not sent."} Tap to retry`;
      retry.addEventListener("click", () => {
        deliver(state.conversations.get(conversationKeyFor(message)), message);
      });
      item.append(retry);
    }
    return item;
  }

  // GROUPS
  function closeDialogs() {
    [el.createGroupDialog, el.groupInfoDialog].forEach((dialog) => {
      if (dialog.open) {
        dialog.close();
      }
    });
  }

  function setDialogMessage(node, text, type = "error") {
    node.textContent = text;
    node.dataset.type = type;
  }

  function knownUsers() {
    return [...state.usernames.entries()]
      .map(([id, username]) => ({ id, username }))
      .sort((a, b) => a.username.localeCompare(b.username));
  }

  function openCreateGroup() {
    el.createGroupForm.reset();
    setDialogMessage(el.createGroupMessage, "");

    const people = knownUsers();
    if (!people.length) {
      const empty = document.createElement("li");
      empty.className = "muted";
      empty.textContent = "No one else has registered yet. You can add people later.";
      el.createGroupPeople.replaceChildren(empty);
    } else {
      el.createGroupPeople.replaceChildren(
        ...people.map((person) => {
          const label = document.createElement("label");
          const box = document.createElement("input");
          box.type = "checkbox";
          box.value = person.id;
          label.append(box, ` ${person.username}`);
          const item = document.createElement("li");
          item.append(label);
          return item;
        })
      );
    }
    el.createGroupDialog.showModal();
    el.groupName.focus();
  }

  // Creates the group, then adds each chosen person.
  async function handleCreateGroup(event) {
    event.preventDefault();
    const name = el.groupName.value.trim();
    if (!name || name.length > 80) {
      setDialogMessage(el.createGroupMessage, ERROR_MESSAGES.INVALID_GROUP_NAME);
      return;
    }
    const memberIds = [...el.createGroupPeople.querySelectorAll("input:checked")].map(
      (box) => box.value
    );

    el.createGroupSubmit.disabled = true;
    setDialogMessage(el.createGroupMessage, "Creating…", "info");
    try {
      const { group } = await api.createGroup(name);
      const conversation = getOrCreateConversation("group", group.id, group.name);
      conversation.createdBy = group.createdBy;
      conversation.memberCount = 1;
      conversation.loaded = true;

      const failed = [];
      for (const userId of memberIds) {
        try {
          await api.addGroupMember(group.id, userId);
          conversation.memberCount += 1;
        } catch {
          failed.push(nameOf(userId));
        }
      }

      el.createGroupDialog.close();
      state.listKind = "groups";
      await openConversation(conversation.key);
      if (failed.length) {
        alertInChat(`Couldn't add: ${failed.join(", ")}. Try again from Info.`);
      }
    } catch (error) {
      setDialogMessage(el.createGroupMessage, describeError(error));
    } finally {
      el.createGroupSubmit.disabled = false;
    }
  }

  function alertInChat(text) {
    const item = document.createElement("li");
    item.className = "list-placeholder";
    item.textContent = text;
    el.messageList.append(item);
  }

  async function openGroupInfo() {
    const conversation = state.conversations.get(state.activeKey);
    if (!conversation || conversation.kind !== "group") {
      return;
    }
    el.groupInfoTitle.textContent = conversation.title;
    el.leaveGroupButton.textContent = "Leave group";
    el.leaveGroupButton.dataset.confirm = "";
    setDialogMessage(el.groupInfoMessage, "");
    el.groupInfoMembers.replaceChildren();
    el.addMemberForm.hidden = true;
    el.groupInfoDialog.showModal();
    await refreshGroupInfo(conversation);
  }

  // Only the creator can add members, so only they see the add form.
  async function refreshGroupInfo(conversation) {
    setDialogMessage(el.groupInfoMessage, "Loading members…", "info");
    try {
      const { members } = await api.groupMembers(conversation.id);
      members.forEach((member) => state.usernames.set(member.id, member.username));
      conversation.memberCount = members.length;
      showChat(conversation);

      el.groupInfoMembers.replaceChildren(
        ...members.map((member) => {
          const item = document.createElement("li");
          const avatar = document.createElement("span");
          avatar.className = "avatar small";
          avatar.textContent = initial(member.username);
          const name = document.createElement("span");
          name.textContent = member.id === state.user.id ? `${member.username} (you)` : member.username;
          item.append(avatar, name);
          if (member.id === conversation.createdBy) {
            const tag = document.createElement("span");
            tag.className = "tag";
            tag.textContent = "creator";
            item.append(tag);
          }
          return item;
        })
      );

      const memberIds = new Set(members.map((m) => m.id));
      const candidates = knownUsers().filter((user) => !memberIds.has(user.id));
      const isCreator = conversation.createdBy === state.user.id;
      el.addMemberForm.hidden = !isCreator || !candidates.length;
      el.addMemberSelect.replaceChildren(
        ...candidates.map((user) => new Option(user.username, user.id))
      );
      setDialogMessage(el.groupInfoMessage, "");
    } catch (error) {
      setDialogMessage(el.groupInfoMessage, describeError(error));
    }
  }

  async function handleAddMember(event) {
    event.preventDefault();
    const conversation = state.conversations.get(state.activeKey);
    const userId = el.addMemberSelect.value;
    if (!conversation || !userId) {
      return;
    }
    try {
      await api.addGroupMember(conversation.id, userId);
      await refreshGroupInfo(conversation);
      setDialogMessage(el.groupInfoMessage, `${nameOf(userId)} was added.`, "info");
      renderConversationList();
    } catch (error) {
      setDialogMessage(el.groupInfoMessage, describeError(error));
    }
  }

  // Leaving needs two taps so nobody leaves by accident.
  async function handleLeaveGroup() {
    const conversation = state.conversations.get(state.activeKey);
    if (!conversation) {
      return;
    }
    if (el.leaveGroupButton.dataset.confirm !== "yes") {
      el.leaveGroupButton.dataset.confirm = "yes";
      el.leaveGroupButton.textContent = "Tap again to leave";
      return;
    }
    try {
      await api.leaveGroup(conversation.id);
      el.groupInfoDialog.close();
      removeConversation(conversation.key);
      renderConversationList();
    } catch (error) {
      el.leaveGroupButton.dataset.confirm = "";
      el.leaveGroupButton.textContent = "Leave group";
      setDialogMessage(el.groupInfoMessage, describeError(error));
    }
  }

  // START-UP: skip the login screen if the session cookie is still valid.
  async function restoreSession() {
    showScreen("loading");
    try {
      const { user } = await api.currentUser();
      enterApp(user);
    } catch (error) {
      leaveApp(error.status === 401 ? "" : describeError(error));
    }
  }

  el.authTabs.forEach((tab) => {
    tab.addEventListener("click", () => setAuthMode(tab.dataset.mode));
  });
  el.listTabs.forEach((tab) => {
    tab.addEventListener("click", () => {
      state.listKind = tab.dataset.list;
      renderConversationList();
    });
  });
  el.authForm.addEventListener("submit", handleAuthSubmit);
  el.logoutButton.addEventListener("click", handleLogout);
  el.composer.addEventListener("submit", handleSend);
  el.backButton.addEventListener("click", closeConversation);
  el.newGroupButton.addEventListener("click", openCreateGroup);
  el.createGroupForm.addEventListener("submit", handleCreateGroup);
  el.groupInfoButton.addEventListener("click", openGroupInfo);
  el.addMemberForm.addEventListener("submit", handleAddMember);
  el.leaveGroupButton.addEventListener("click", handleLeaveGroup);
  document.querySelectorAll("[data-close-dialog]").forEach((button) => {
    button.addEventListener("click", () => button.closest("dialog").close());
  });
  window.addEventListener("online", retryFailedMessages);

  state.protocol = storage.get(PROTOCOL_KEY) === "ws" ? "ws" : "rest";
  el.protocolSelect.value = state.protocol;
  el.protocolSelect.addEventListener("change", () => setProtocol(el.protocolSelect.value));

  setAuthMode("login");
  restoreSession();
})();
