const { EventEmitter } = require("node:events");

const { validateMessage } = require("../../shared/message");

function createMessageStore(db) {
  const events = new EventEmitter();

  const findUser = db.prepare("SELECT id FROM users WHERE id = ?");
  const findGroup = db.prepare("SELECT id FROM chat_groups WHERE id = ?");
  const isGroupMember = db.prepare(
    "SELECT 1 FROM group_members WHERE group_id = ? AND user_id = ?"
  );
  const findGroupRecipients = db.prepare(
    "SELECT user_id FROM group_members WHERE group_id = ? AND user_id != ?"
  );
  const findMessageById = db.prepare(`
    SELECT sequence, id, sender_id, recipient_id, group_id, body, created_at
    FROM messages
    WHERE id = ?
  `);
  const insertMessage = db.prepare(`
    INSERT INTO messages
      (sequence, id, sender_id, recipient_id, group_id, body, created_at)
    VALUES
      (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO NOTHING
  `);
  const insertDeliveryStatus = db.prepare(`
    INSERT INTO delivery_status (message_id, user_id, status, updated_at)
    VALUES (?, ?, 'sent', ?)
  `);
  const nextSequence = db.prepare(
    "SELECT COALESCE(MAX(sequence), 0) + 1 AS sequence FROM messages"
  );

  function isSameMessage(existing, senderId, message) {
    return (
      existing.sender_id === senderId &&
      existing.recipient_id === message.recipientId &&
      existing.group_id === message.groupId &&
      existing.body === message.body
    );
  }

  const saveMessage = db.transaction((senderId, message) => {
    let recipientIds = [];

    if (message.recipientId) {
      if (!findUser.get(message.recipientId)) {
        return {
          error: {
            status: 404,
            code: "RECIPIENT_NOT_FOUND",
            message: "Recipient not found."
          }
        };
      }
      recipientIds = [message.recipientId];
    } else {
      if (!findGroup.get(message.groupId)) {
        return {
          error: { status: 404, code: "GROUP_NOT_FOUND", message: "Group not found." }
        };
      }
      if (!isGroupMember.get(message.groupId, senderId)) {
        return {
          error: {
            status: 403,
            code: "NOT_GROUP_MEMBER",
            message: "You must be a group member to send messages there."
          }
        };
      }
      recipientIds = findGroupRecipients
        .all(message.groupId, senderId)
        .map((member) => member.user_id);
    }

    const existing = findMessageById.get(message.id);
    if (existing) {
      return isSameMessage(existing, senderId, message)
        ? { message: existing, duplicate: true }
        : {
            error: {
              status: 409,
              code: "MESSAGE_ID_CONFLICT",
              message: "That message ID was already used for a different message."
            }
          };
    }

    const createdAt = Date.now();
    const sequence = nextSequence.get().sequence;
    const inserted = insertMessage.run(
      sequence,
      message.id,
      senderId,
      message.recipientId,
      message.groupId,
      message.body,
      createdAt
    );

    if (inserted.changes === 0) {
      const duplicate = findMessageById.get(message.id);
      return isSameMessage(duplicate, senderId, message)
        ? { message: duplicate, duplicate: true }
        : {
            error: {
              status: 409,
              code: "MESSAGE_ID_CONFLICT",
              message: "That message ID was already used for a different message."
            }
          };
    }

    for (const recipientId of recipientIds) {
      insertDeliveryStatus.run(message.id, recipientId, createdAt);
    }

    return {
      message: {
        sequence,
        id: message.id,
        sender_id: senderId,
        recipient_id: message.recipientId,
        group_id: message.groupId,
        body: message.body,
        created_at: createdAt
      },
      duplicate: false
    };
  });


  const highestSequence = db.prepare(
    "SELECT COALESCE(MAX(sequence), 0) AS sequence FROM messages"
  );
  const findMessagesAfter = db.prepare(`
    SELECT sequence, id, sender_id, recipient_id, group_id, body, created_at
    FROM messages
    WHERE sequence > ?
    ORDER BY sequence ASC
  `);
  const findRecipientIds = db.prepare(
    "SELECT user_id FROM delivery_status WHERE message_id = ?"
  );

  let lastSequence = highestSequence.get().sequence;

  function checkForNewMessages() {
    const rows = findMessagesAfter.all(lastSequence);
    for (const row of rows) {
      lastSequence = row.sequence;
      const recipientIds = findRecipientIds.all(row.id).map((r) => r.user_id);
      events.emit("message:created", { message: row, recipientIds });
    }
  }

  function sendMessage(senderId, input) {
    const checked = validateMessage(input, senderId);
    if (!checked.ok) {
      return { error: checked.error };
    }

    const result = saveMessage.immediate(senderId, checked.message);
    checkForNewMessages();
    return result;
  }

  const timer = setInterval(() => {
    try {
      checkForNewMessages();
    } catch (error) {
      console.error("Message check failed:", error);
    }
  }, 500);
  timer.unref();

  function close() {
    clearInterval(timer);
  }

  return { events, sendMessage, close };
}

module.exports = { createMessageStore };