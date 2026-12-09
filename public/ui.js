/*
 * public/ui.js — Member 4: Mobile Web UI
 *
 * PR 1: app shell, login/register, logout, session restore.
 * PR 2: people list, one chat log per person, sending with status ticks,
 *       live incoming messages (long polling), unread badges, phone layout.
 * Groups: group list, create group + add people, group chat with sender
 *       names, group info (members, add member, leave). Uses Member 3's
 *       /api/groups routes.
 *
 * How data flows:
 *   - All network calls go through `api` (RestChatClient from rest-client.js).
 *     The protocol switch will later swap in the WebSocket client.
 *   - Every conversation keeps its own list of messages in memory, so each
 *     person has a separate chat log.
 *   - A background "poll loop" keeps one request open to /api/messages/poll.
 *     The server answers as soon as a message for us arrives (or after 25 s),
 *     and we immediately open the next request. That gives real-time delivery
 *     over plain HTTP.
 *
 * Message status shown on our own messages:
 *   pending   (clock)  we created it, the server hasn't confirmed yet
 *   sent      ✓        the server saved it
 *   delivered ✓✓       the recipient's app confirmed it (POST /api/messages/:id/ack)
 *   failed    !        the request failed; tap to retry with the SAME id,
 *                      so the server never stores it twice
 */
(function startUi() {
  "use strict";

  // ===========================================================================
  // Setup
  // ===========================================================================

  const api = new RestChatClient();

  // Same rules as server/routes/auth.js, checked here for instant feedback.
  const USERNAME_PATTERN = /^[a-zA-Z0-9_]{3,30}$/;
  const MIN_PASSWORD_LENGTH = 8;
  const MAX_PASSWORD_LENGTH = 128;

  const POLL_RETRY_DELAYS_MS = [1000, 2000, 5000, 10000]; // back off when the server is unreachable
  const STATUS_REFRESH_MS = 4000; // how often we re-check ✓ → ✓✓ in the open chat
  const LIST_REFRESH_MS = 30000; // picks up new users and groups we were added to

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

  // Higher number = further along. Used so a status never goes backwards
  // (for example an old "sent" response arriving after we already saw "delivered").
  const STATUS_RANK = { failed: 0, pending: 1, sent: 2, delivered: 3 };

  const state = {
    user: null, // { id, username } after login
    authMode: "login",
    busy: false,

    // key -> conversation. Key is "user:<id>" or "group:<id>".
    // conversation = { key, kind, id, title, messages: [], byId: Map, loaded, unread, lastAt }
    // Groups also have: createdBy, memberCount.
    conversations: new Map(),
    usernames: new Map(), // userId -> username, to show who wrote each group message
    activeKey: null,
    listKind: "users",

    // Long polling
    cursor: 0, // last message sequence we've received
    session: 0, // increases on every login/logout so old loops know to stop
    pollAbort: null, // lets us cancel the open poll request on logout
    timers: [],

    // Ids of received messages we've already confirmed (or are confirming),
    // so each acknowledgement is only sent once.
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

  // ===========================================================================
  // Small helpers
  // ===========================================================================

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function formatTime(timestamp) {
    return new Date(timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  }

  /** Username for an id ("You" for ourselves). */
  function nameOf(userId) {
    if (userId === state.user.id) {
      return "You";
    }
    return state.usernames.get(userId) || "Someone";
  }

  function initial(name) {
    return (name || "?").charAt(0).toUpperCase();
  }

  /** Turns any error into text a user can understand. */
  function describeError(error) {
    if (error && ERROR_MESSAGES[error.code]) {
      return ERROR_MESSAGES[error.code];
    }
    // fetch() throws a TypeError when the server can't be reached at all.
    if (error instanceof TypeError) {
      return "Can't reach the server. Check that you're on the same Wi-Fi.";
    }
    return (error && error.message) || "Something went wrong. Please try again.";
  }

  /** localStorage can throw (private mode, blocked storage), so always wrap it. */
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
        /* not critical: we just catch up from the start next time */
      }
    }
  };
  const cursorKey = () => `chat:cursor:${state.user.id}`;

  // ===========================================================================
  // Screens
  // ===========================================================================

  function showScreen(name) {
    el.loadingScreen.hidden = name !== "loading";
    el.authScreen.hidden = name !== "auth";
    el.appScreen.hidden = name !== "app";
  }

  /** Called after a successful login or session restore. */
  function enterApp(user) {
    state.user = user;
    state.session += 1;
    state.conversations.clear();
    state.activeKey = null;
    state.cursor = 0;
    state.listKind = "users";
    state.acked.clear();
    state.usernames.clear();

    el.meName.textContent = user.username;
    el.meAvatar.textContent = initial(user.username);
    showChat(null);
    showScreen("app");

    loadUsers();
    loadGroups();
    startBackgroundWork(state.session);
  }

  /** Stops all background work and goes back to the login screen. */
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

  // ===========================================================================
  // Login / register form (PR 1)
  // ===========================================================================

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
    el.authMessage.textContent = text; // textContent, never innerHTML: no HTML injection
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
        await api.register(username, password); // registering doesn't log in, so we log in next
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
    stopBackgroundWork(); // stop polling first so it doesn't hit a 401
    try {
      await api.logout();
    } catch (error) {
      console.warn("Logout request failed:", error);
    } finally {
      el.logoutButton.disabled = false;
      leaveApp("You have logged out.");
    }
  }

  // ===========================================================================
  // Conversations
  // ===========================================================================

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
        loaded: false, // true once the full history has been fetched
        unread: 0,
        lastAt: 0
      };
      state.conversations.set(key, conversation);
    } else if (title) {
      conversation.title = title;
    }
    return conversation;
  }

  /** Which conversation does this message belong to (from our point of view)? */
  function conversationKeyFor(message) {
    if (message.groupId) {
      return `group:${message.groupId}`;
    }
    const otherUserId = message.senderId === state.user.id ? message.recipientId : message.senderId;
    return `user:${otherUserId}`;
  }

  /**
   * Adds a message to a conversation, or updates it if we already have it.
   * Matching by id is what keeps the chat free of duplicates, even if the same
   * message comes back from history, polling and a retry.
   */
  function mergeMessage(conversation, incoming) {
    const existing = conversation.byId.get(incoming.id);
    if (existing) {
      if (incoming.cursor !== undefined) {
        existing.cursor = incoming.cursor;
      }
      if (incoming.createdAt) {
        existing.createdAt = incoming.createdAt;
      }
      // Never move a status backwards (except failed -> anything, which is a retry).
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
    // Server order (cursor) first; messages not saved yet (no cursor) stay at the end.
    conversation.messages.sort(
      (a, b) => (a.cursor ?? Infinity) - (b.cursor ?? Infinity) || a.createdAt - b.createdAt
    );
    conversation.lastAt = Math.max(conversation.lastAt, message.createdAt || 0);
    return message;
  }

  /** Converts a message from the server's format into the one the UI uses. */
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
        return; // the user logged out while we were waiting
      }
      for (const user of users) {
        state.usernames.set(user.id, user.username);
        getOrCreateConversation("user", user.id, user.username);
      }
      if (state.activeKey) {
        renderIfActive(state.conversations.get(state.activeKey)); // sender names may have changed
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

  /** Loads the groups we belong to (GET /api/groups). */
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
      // Forget groups we're no longer in (for example after leaving on another device).
      for (const conversation of [...state.conversations.values()]) {
        if (conversation.kind === "group" && !current.has(conversation.key)) {
          removeConversation(conversation.key);
        }
      }
      if (state.activeKey) {
        showChat(state.conversations.get(state.activeKey)); // member count may have changed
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

  function removeConversation(key) {
    state.conversations.delete(key);
    if (state.activeKey === key) {
      closeConversation();
    }
  }

  /** Fetches the full history of a conversation, page by page. */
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
    if (state.activeKey === key) {
      renderMessages(conversation);
    }
    renderConversationList(); // shows the last message preview now that history is loaded
  }

  function closeConversation() {
    state.activeKey = null;
    showChat(null);
    renderConversationList();
  }

  // ===========================================================================
  // Sending
  // ===========================================================================

  async function handleSend(event) {
    event.preventDefault();
    const conversation = state.conversations.get(state.activeKey);
    const body = el.composerInput.value.trim();
    if (!conversation || !body) {
      return;
    }

    // Show it straight away as "pending" (optimistic UI), then confirm with the server.
    const message = mergeMessage(conversation, {
      id: api.createMessageId(), // created ONCE here and reused for every retry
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

  /** Sends (or re-sends) one message and updates its status. */
  async function deliver(conversation, message) {
    message.status = "pending";
    message.error = "";
    renderIfActive(conversation);

    const payload = { id: message.id, body: message.body };
    if (message.groupId) {
      payload.groupId = message.groupId;
    } else {
      payload.recipientId = message.recipientId;
    }

    try {
      // 201 = new message, 200 = the server already had this id (a retry). Both are fine.
      const result = await api.sendMessage(payload);
      mergeMessage(conversation, fromServer(result.message));
    } catch (error) {
      if (error.status === 401) {
        leaveApp("Your session expired. Please log in again.");
        return;
      }
      message.status = "failed";
      message.error = describeError(error);
    }
    renderIfActive(conversation);
  }

  /** When the phone gets its connection back, re-send everything that failed. */
  function retryFailedMessages() {
    for (const conversation of state.conversations.values()) {
      for (const message of conversation.messages) {
        if (message.status === "failed") {
          deliver(conversation, message);
        }
      }
    }
  }

  // ===========================================================================
  // Receiving (long polling) and status refresh
  // ===========================================================================

  function startBackgroundWork(session) {
    pollLoop(session);
    state.timers.push(setInterval(refreshOpenChatStatuses, STATUS_REFRESH_MS));
    state.timers.push(setInterval(loadUsers, LIST_REFRESH_MS));
    state.timers.push(setInterval(loadGroups, LIST_REFRESH_MS));
  }

  function stopBackgroundWork() {
    state.session += 1; // makes any running pollLoop exit
    if (state.pollAbort) {
      state.pollAbort.abort(); // cancels the request that is waiting on the server
    }
    state.timers.forEach(clearInterval);
    state.timers = [];
  }

  /**
   * Where should polling start?
   *  - Saved cursor from last time: start there, so messages that arrived while
   *    we were offline come in as unread.
   *  - First time on this device: skip old messages quickly (timeoutMs 0);
   *    the history is loaded anyway when a chat is opened.
   */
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

  async function pollLoop(session) {
    let failures = 0;
    let needStartCursor = true;

    while (session === state.session) {
      try {
        if (needStartCursor) {
          state.cursor = await findStartCursor(session);
          needStartCursor = false;
          setConnection(true); // the server answered, so we're connected

        }

        state.pollAbort = new AbortController();
        const result = await api.poll(state.cursor, { signal: state.pollAbort.signal });
        if (session !== state.session) {
          return;
        }

        result.messages.forEach((message) => receive(fromServer(message)));
        state.cursor = result.nextCursor;
        storage.set(cursorKey(), String(state.cursor));
        failures = 0;
        setConnection(true);
      } catch (error) {
        if (session !== state.session || error.name === "AbortError") {
          return; // we logged out on purpose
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

  /** Handles one message pushed to us by the server. */
  function receive(message) {
    const key = conversationKeyFor(message);
    let conversation = state.conversations.get(key);
    if (!conversation) {
      // A person or group we don't know yet: someone who just registered,
      // or a group someone just added us to. Show it now, fetch the real name.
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

  /**
   * Tells the server "this message reached my app" (Member 3's ack route).
   * That is what turns the sender's ✓ into ✓✓. Only for messages from other
   * people that aren't confirmed yet. Safe to repeat: the server ignores
   * a second ack for the same message.
   */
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
      // Forget it so the next history load or poll tries again.
      state.acked.delete(message.id);
      if (error.status === 401) {
        leaveApp("Your session expired. Please log in again.");
      }
    });
  }

  /**
   * Polling only brings messages *to* us, so to turn our own ✓ into ✓✓ we
   * re-read the open chat from our oldest not-yet-delivered message.
   */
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
      /* next tick will try again */
    }
  }

  function setConnection(connected) {
    el.connection.textContent = connected ? "connected" : "reconnecting…";
    el.connection.classList.toggle("online", connected);
  }

  // ===========================================================================
  // Rendering
  // ===========================================================================

  /** On phones, shows either the list or the open chat (CSS reads .chat-open). */
  function showChat(conversation) {
    el.layout.classList.toggle("chat-open", Boolean(conversation));
    el.chatEmpty.hidden = Boolean(conversation);
    el.chatView.hidden = !conversation;
    if (conversation) {
      const isGroup = conversation.kind === "group";
      el.chatTitle.textContent = conversation.title;
      el.chatAvatar.textContent = initial(conversation.title);
      el.chatAvatar.classList.toggle("group", isGroup);
      el.chatSubtitle.textContent =
        isGroup && conversation.memberCount ? `${conversation.memberCount} members` : "";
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
      // Most recent chat first, then alphabetical.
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

  /** Unread totals on the Chats / Groups tabs, so you notice messages in the other tab. */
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
    // Only jump to the bottom if the user was already near it (don't yank them while reading).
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

    // In groups, show who wrote each message from someone else.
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

  // ===========================================================================
  // Groups: create, info, add member, leave
  // ===========================================================================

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

  /** People we can pick from, sorted by name. */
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
      // 1) create the group (we become its creator and first member)
      const { group } = await api.createGroup(name);
      const conversation = getOrCreateConversation("group", group.id, group.name);
      conversation.createdBy = group.createdBy;
      conversation.memberCount = 1;
      conversation.loaded = true; // brand new, nothing to load

      // 2) add each chosen person; keep going if one fails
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

  /** Shows a one-off notice at the bottom of the open chat. */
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

  /** Loads the member list and, for the creator, the "add member" picker. */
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

      // Only the creator may add people, so only they see the picker.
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

  /** Leaving needs two taps, so nobody leaves a group by accident. */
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

  // ===========================================================================
  // Start-up
  // ===========================================================================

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

  setAuthMode("login");
  restoreSession();
})();
