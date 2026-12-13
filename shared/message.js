const MESSAGE_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_BODY_LENGTH = 4000;

function invalid(code, message) {
  return { ok: false, error: { status: 400, code, message } };
}
function validateMessage(input, senderId) {
  const id = typeof input?.id === "string" ? input.id : "";
  const body = typeof input?.body === "string" ? input.body : "";
  const recipientId = typeof input?.recipientId === "string" ? input.recipientId : null;
  const groupId = typeof input?.groupId === "string" ? input.groupId : null;

  if (!MESSAGE_ID_PATTERN.test(id)) {
    return invalid("INVALID_MESSAGE_ID", "Message id must be a UUID.");
  }
  if (!body.trim() || body.length > MAX_BODY_LENGTH) {
    return invalid(
      "INVALID_MESSAGE_BODY",
      `Message body must be between 1 and ${MAX_BODY_LENGTH} characters.`
    );
  }
  if (Boolean(recipientId) === Boolean(groupId)) {
    return invalid("INVALID_DESTINATION", "Provide exactly one of recipientId or groupId.");
  }
  if (
    (recipientId && !MESSAGE_ID_PATTERN.test(recipientId)) ||
    (groupId && !MESSAGE_ID_PATTERN.test(groupId))
  ) {
    return invalid("INVALID_DESTINATION", "Destination id must be a UUID.");
  }
  if (recipientId === senderId) {
    return invalid("INVALID_DESTINATION", "You cannot send a message to yourself.");
  }

  return { ok: true, message: { id, recipientId, groupId, body } };
}


function encodeMessage(row) {
  return {
    cursor: row.sequence ?? row.cursor,
    id: row.id,
    senderId: row.sender_id,
    recipientId: row.recipient_id,
    groupId: row.group_id,
    body: row.body,
    createdAt: row.created_at,
    deliveryStatus: row.delivery_status ?? "sent"
  };
}

module.exports = { MAX_BODY_LENGTH, MESSAGE_ID_PATTERN, encodeMessage, validateMessage };
