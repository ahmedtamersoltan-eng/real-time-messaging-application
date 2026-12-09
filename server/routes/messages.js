const express = require("express");

const { requireAuth } = require("../middleware/require-auth");

const MESSAGE_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_BODY_LENGTH = 4000;
const MAX_PAGE_SIZE = 100;
const DEFAULT_PAGE_SIZE = 50;
const MAX_POLL_TIMEOUT_MS = 25000;
const POLL_INTERVAL_MS = 500;

function asyncRoute(handler) {
  return (req, res, next) => {
    Promise.resolve(handler(req, res, next)).catch(next);
  };
}

function sendError(res, status, code, message) {
  return res.status(status).json({ error: { code, message } });
}

function parseInteger(value, defaultValue, minimum, maximum) {
  if (value === undefined) {
    return defaultValue;
  }

  if (typeof value !== "string" || !/^\d+$/.test(value)) {
    return null;
  }

  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= minimum && parsed <= maximum ? parsed : null;
}

function createMessagesRouter(db) {
  const router = express.Router();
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

  const historySelect = `
    SELECT
      m.sequence AS cursor,
      m.id,
      m.sender_id,
      m.recipient_id,
      m.group_id,
      m.body,
      m.created_at,
      CASE
        WHEN m.sender_id = ? THEN
          CASE WHEN EXISTS (
            SELECT 1 FROM delivery_status pending
            WHERE pending.message_id = m.id AND pending.status != 'delivered'
          ) THEN 'sent' ELSE 'delivered' END
        ELSE COALESCE((
          SELECT received.status FROM delivery_status received
          WHERE received.message_id = m.id AND received.user_id = ?
        ), 'sent')
      END AS delivery_status
    FROM messages m
  `;
  const privateHistory = db.prepare(`
    ${historySelect}
    WHERE m.sequence > ?
      AND (
        (m.sender_id = ? AND m.recipient_id = ?) OR
        (m.sender_id = ? AND m.recipient_id = ?)
      )
    ORDER BY m.sequence ASC
    LIMIT ?
  `);
  const groupHistory = db.prepare(`
    ${historySelect}
    WHERE m.sequence > ? AND m.group_id = ?
    ORDER BY m.sequence ASC
    LIMIT ?
  `);
  const highestSequence = db.prepare(
    "SELECT COALESCE(MAX(sequence), 0) AS sequence FROM messages"
  );
  const pollMessages = db.prepare(`
    ${historySelect}
    WHERE m.sequence > ? AND m.sequence <= ?
      AND m.sender_id != ?
      AND (
        m.recipient_id = ? OR
        m.group_id IN (
          SELECT group_id FROM group_members WHERE user_id = ?
        )
      )
    ORDER BY m.sequence ASC
    LIMIT ?
  `);
  const markDelivered = db.prepare(`
    UPDATE delivery_status
    SET status = 'delivered', updated_at = ?
    WHERE message_id = ? AND user_id = ? AND status != 'delivered'
  `);
  const findDelivery = db.prepare(`
  SELECT status
  FROM delivery_status
  WHERE message_id = ? AND user_id = ?
`);

router.post("/:messageId/ack", requireAuth(db), (req, res) => {
  const messageId = req.params.messageId;

  if (!MESSAGE_ID_PATTERN.test(messageId)) {
    return sendError(
      res,
      400,
      "INVALID_MESSAGE_ID",
      "Message id must be a UUID."
    );
  }

  const delivery = findDelivery.get(messageId, req.user.id);

  if (!delivery) {
    return sendError(
      res,
      404,
      "DELIVERY_NOT_FOUND",
      "This message is not waiting for acknowledgement from you."
    );
  }

  const alreadyAcknowledged = delivery.status === "delivered";

  markDelivered.run(Date.now(), messageId, req.user.id);

  return res.json({
    acknowledged: true,
    alreadyAcknowledged
  });
});



  function presentMessage(row) {
    return {
      cursor: row.cursor,
      id: row.id,
      senderId: row.sender_id,
      recipientId: row.recipient_id,
      groupId: row.group_id,
      body: row.body,
      createdAt: row.created_at,
      deliveryStatus: row.delivery_status
    };
  }

  router.post(
    "/",
    requireAuth(db),
    (req, res, next) => {
      const body = req.body;
      const id = typeof body?.id === "string" ? body.id : "";
      const text = typeof body?.body === "string" ? body.body.trim() : "";
      const recipientId = typeof body?.recipientId === "string" ? body.recipientId : null;
      const groupId = typeof body?.groupId === "string" ? body.groupId : null;

      if (!MESSAGE_ID_PATTERN.test(id)) {
        return sendError(res, 400, "INVALID_MESSAGE_ID", "Message id must be a UUID.");
      }
      if (!text || text.length > MAX_BODY_LENGTH) {
        return sendError(
          res,
          400,
          "INVALID_MESSAGE_BODY",
          `Message body must be between 1 and ${MAX_BODY_LENGTH} characters.`
        );
      }
      if (Boolean(recipientId) === Boolean(groupId)) {
        return sendError(
          res,
          400,
          "INVALID_DESTINATION",
          "Provide exactly one of recipientId or groupId."
        );
      }
      if (
        (recipientId && !MESSAGE_ID_PATTERN.test(recipientId)) ||
        (groupId && !MESSAGE_ID_PATTERN.test(groupId))
      ) {
        return sendError(res, 400, "INVALID_DESTINATION", "Destination id must be a UUID.");
      }
      if (recipientId === req.user.id) {
        return sendError(res, 400, "INVALID_DESTINATION", "You cannot send a message to yourself.");
      }

      const message = { id, recipientId, groupId, body: text };
      Promise.resolve()
        .then(() => saveMessage.immediate(req.user.id, message))
        .then((result) => {
          if (result.error) {
            return sendError(
              res,
              result.error.status,
              result.error.code,
              result.error.message
            );
          }

          const row = result.message;
          return res.status(result.duplicate ? 200 : 201).json({
            message: {
              cursor: row.sequence,
              id: row.id,
              senderId: row.sender_id,
              recipientId: row.recipient_id,
              groupId: row.group_id,
              body: row.body,
              createdAt: row.created_at,
              deliveryStatus: "sent"
            },
            duplicate: result.duplicate
          });
        })
        .catch(next);
    }
  );

  router.get("/", requireAuth(db), (req, res) => {
    const recipientId = typeof req.query.with === "string" ? req.query.with : null;
    const groupId = typeof req.query.groupId === "string" ? req.query.groupId : null;
    const after = parseInteger(req.query.after, 0, 0, Number.MAX_SAFE_INTEGER);
    const limit = parseInteger(req.query.limit, DEFAULT_PAGE_SIZE, 1, MAX_PAGE_SIZE);

    if (Boolean(recipientId) === Boolean(groupId)) {
      return sendError(
        res,
        400,
        "INVALID_CONVERSATION",
        "Provide exactly one of with or groupId."
      );
    }
    if (after === null || limit === null) {
      return sendError(res, 400, "INVALID_PAGINATION", "after or limit is invalid.");
    }

    let rows;
    if (recipientId) {
      if (!MESSAGE_ID_PATTERN.test(recipientId)) {
        return sendError(res, 400, "INVALID_CONVERSATION", "User id must be a UUID.");
      }
      if (recipientId === req.user.id) {
        return sendError(res, 400, "INVALID_CONVERSATION", "Choose another user.");
      }
      if (!findUser.get(recipientId)) {
        return sendError(res, 404, "USER_NOT_FOUND", "User not found.");
      }

      rows = privateHistory.all(
        req.user.id,
        req.user.id,
        after,
        req.user.id,
        recipientId,
        recipientId,
        req.user.id,
        limit + 1
      );
    } else {
      if (!MESSAGE_ID_PATTERN.test(groupId)) {
        return sendError(res, 400, "INVALID_CONVERSATION", "Group id must be a UUID.");
      }
      if (!findGroup.get(groupId)) {
        return sendError(res, 404, "GROUP_NOT_FOUND", "Group not found.");
      }
      if (!isGroupMember.get(groupId, req.user.id)) {
        return sendError(res, 403, "NOT_GROUP_MEMBER", "You are not a member of this group.");
      }

      rows = groupHistory.all(req.user.id, req.user.id, after, groupId, limit + 1);
    }

    const hasMore = rows.length > limit;
    if (hasMore) {
      rows = rows.slice(0, limit);
    }
    
    const messages = rows.map(presentMessage);
    return res.json({
      messages,
      nextCursor: messages.length ? messages[messages.length - 1].cursor : after,
      hasMore
    });
  });

  router.get(
    "/poll",
    requireAuth(db),
    asyncRoute(async (req, res) => {
      const after = parseInteger(req.query.after, 0, 0, Number.MAX_SAFE_INTEGER);
      const timeoutMs = parseInteger(req.query.timeoutMs, MAX_POLL_TIMEOUT_MS, 0, MAX_POLL_TIMEOUT_MS);
      if (after === null || timeoutMs === null) {
        return sendError(res, 400, "INVALID_POLL_OPTIONS", "after or timeoutMs is invalid.");
      }

      let disconnected = false;
      const onClose = () => {
        if (!res.writableEnded) {
          disconnected = true;
        }
      };
      res.on("close", onClose);

      try {
        const deadline = Date.now() + timeoutMs;
        let cursor = after;

        do {
          if (disconnected) {
            return;
          }

          const highWater = highestSequence.get().sequence;
          let rows = pollMessages.all(
            req.user.id,
            req.user.id,
            cursor,
            highWater,
            req.user.id,
            req.user.id,
            req.user.id,
            MAX_PAGE_SIZE + 1
          );

          if (rows.length) {
            const hasMore = rows.length > MAX_PAGE_SIZE;
            if (hasMore) {
              rows = rows.slice(0, MAX_PAGE_SIZE);
            }
           
            const messages = rows.map(presentMessage);
            return res.json({
              messages,
              nextCursor: hasMore ? messages[messages.length - 1].cursor : highWater,
              hasMore
            });
          }

          cursor = Math.max(cursor, highWater);
          const remaining = deadline - Date.now();
          if (remaining <= 0) {
            break;
          }
          await new Promise((resolve) =>
            setTimeout(resolve, Math.min(POLL_INTERVAL_MS, remaining))
          );
        } while (!disconnected);

        if (!disconnected) {
          return res.json({ messages: [], nextCursor: cursor, hasMore: false });
        }
      } finally {
        res.off("close", onClose);
      }
    })
  );

  return router;
}

module.exports = { createMessagesRouter };
