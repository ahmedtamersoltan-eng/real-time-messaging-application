const api = new RestChatClient();
const statusMessage = document.querySelector("#status");
const authPanel = document.querySelector("#auth-panel");
const chatPanel = document.querySelector("#chat-panel");
const accountDetails = document.querySelector("#account-details");
const recipientInput = document.querySelector("#recipient-id");
const messageInput = document.querySelector("#message");
const messageList = document.querySelector("#messages");
const displayedMessages = new Map();

let currentUser = null;
let activeRecipientId = null;
let pollCursor = 0;
let pollController = null;

function showStatus(message, isError = false) {
  statusMessage.textContent = message;
  statusMessage.classList.toggle("error", isError);
}

function setAuthenticatedUser(user) {
  currentUser = user;
  authPanel.hidden = true;
  chatPanel.hidden = false;
  accountDetails.textContent = `${user.username} — your user ID: ${user.id}`;
  pollCursor = 0;
  void receiveMessages();
}

function clearAuthenticatedUser() {
  currentUser = null;
  activeRecipientId = null;
  if (pollController) {
    pollController.abort();
    pollController = null;
  }
  authPanel.hidden = false;
  chatPanel.hidden = true;
  accountDetails.textContent = "";
  messageList.replaceChildren();
  displayedMessages.clear();
}

function belongsToActiveConversation(message) {
  if (!activeRecipientId || message.groupId) {
    return false;
  }

  return (
    (message.senderId === currentUser.id && message.recipientId === activeRecipientId) ||
    (message.senderId === activeRecipientId && message.recipientId === currentUser.id)
  );
}

function displayMessage(message) {
  if (!belongsToActiveConversation(message)) {
    return;
  }

  let item = displayedMessages.get(message.id);
  if (!item) {
    item = document.createElement("li");
    item.dataset.cursor = String(message.cursor);
    displayedMessages.set(message.id, item);
    const nextMessage = Array.from(messageList.children).find(
      (candidate) => Number(candidate.dataset.cursor) > message.cursor
    );
    messageList.insertBefore(item, nextMessage || null);
  }

  item.className = message.senderId === currentUser.id ? "outgoing" : "incoming";
  item.replaceChildren();

  const content = document.createElement("span");
  content.textContent = `${message.senderId === currentUser.id ? "You" : "Contact"}: ${message.body}`;
  item.append(content);

  const details = document.createElement("small");
  details.textContent = `${new Date(message.createdAt).toLocaleString()} · ${message.deliveryStatus}`;
  item.append(details);
}

async function receiveMessages() {
  while (currentUser) {
    const controller = new AbortController();
    pollController = controller;

    try {
      const result = await api.poll(pollCursor, {
        timeoutMs: 25000,
        signal: controller.signal
      });
      if (!currentUser) {
        return;
      }

      pollCursor = Math.max(pollCursor, result.nextCursor);
      result.messages.forEach(displayMessage);
    } catch (error) {
      if (controller.signal.aborted) {
        return;
      }
      if (error.status === 401) {
        clearAuthenticatedUser();
        showStatus("Your session expired. Please log in again.", true);
        return;
      }

      showStatus(`Polling failed: ${error.message}. Retrying shortly.`, true);
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
}

document.querySelector("#register-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const formElement = event.currentTarget;
  const form = new FormData(formElement);

  try {
    await api.register(form.get("username"), form.get("password"));
    formElement.reset();
    showStatus("Account created. Log in with your new username and password.");
  } catch (error) {
    showStatus(error.message, true);
  }
});

document.querySelector("#login-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const formElement = event.currentTarget;
  const form = new FormData(formElement);

  try {
    const result = await api.login(form.get("username"), form.get("password"));
    formElement.reset();
    setAuthenticatedUser(result.user);
    showStatus("Logged in. Enter a contact's user ID to load a conversation.");
  } catch (error) {
    showStatus(error.message, true);
  }
});

document.querySelector("#logout-button").addEventListener("click", async () => {
  try {
    await api.logout();
    clearAuthenticatedUser();
    showStatus("Logged out.");
  } catch (error) {
    showStatus(error.message, true);
  }
});

document.querySelector("#conversation-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const recipientId = recipientInput.value.trim();
  activeRecipientId = recipientId;
  messageList.replaceChildren();
  displayedMessages.clear();
  showStatus("Loading conversation history...");

  try {
    let after = 0;
    let hasMore = true;
    while (hasMore && activeRecipientId === recipientId) {
      const page = await api.history({ with: recipientId, after, limit: 100 });
      page.messages.forEach(displayMessage);
      after = page.nextCursor;
      hasMore = page.hasMore;
    }

    if (activeRecipientId === recipientId) {
      showStatus("History loaded. Incoming messages arrive through long polling.");
    }
  } catch (error) {
    showStatus(error.message, true);
  }
});

document.querySelector("#message-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const body = messageInput.value.trim();
  if (!activeRecipientId || !body) {
    showStatus("Load a conversation and enter a message first.", true);
    return;
  }

  try {
    const result = await api.sendMessage({
      id: api.createMessageId(),
      recipientId: activeRecipientId,
      body
    });
    displayMessage(result.message);
    messageInput.value = "";
    showStatus("Message saved and sent.");
  } catch (error) {
    showStatus(error.message, true);
  }
});

window.addEventListener("pagehide", () => {
  if (pollController) {
    pollController.abort();
  }
});

api.currentUser()
  .then((result) => {
    setAuthenticatedUser(result.user);
    showStatus("Welcome back. Your incoming messages are syncing.");
  })
  .catch((error) => {
    if (error.status !== 401) {
      showStatus(error.message, true);
    }
  });
