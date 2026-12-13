const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const test = require("node:test");

const { encodeMessage, validateMessage } = require("../shared/message");

test("validateMessage accepts a correct private message and preserves the body", () => {
  const id = randomUUID();
  const recipientId = randomUUID();
  const result = validateMessage({ id, recipientId, body: "  hi  " }, randomUUID());

  assert.equal(result.ok, true);
  assert.deepEqual(result.message, { id, recipientId, groupId: null, body: "  hi  " });
});

test("validateMessage preserves whitespace and escaped characters inside the body", () => {
  const id = randomUUID();
  const recipientId = randomUUID();
  const body = "\t\nArabic العربية | braces {} \\\\ literal \\n and quote \"\n";
  const result = validateMessage({ id, recipientId, body }, randomUUID());

  assert.equal(result.ok, true);
  assert.equal(result.message.body, body);
});

test("validateMessage rejects broken messages with the REST error codes", () => {
  const me = randomUUID();
  const other = randomUUID();
  const id = randomUUID();

  assert.equal(validateMessage(null, me).error.code, "INVALID_MESSAGE_ID");
  assert.equal(validateMessage({ id: "abc", recipientId: other, body: "hi" }, me).error.code, "INVALID_MESSAGE_ID");
  assert.equal(validateMessage({ id, recipientId: other, body: "   " }, me).error.code, "INVALID_MESSAGE_BODY");
  assert.equal(validateMessage({ id, recipientId: other, body: "x".repeat(4001) }, me).error.code, "INVALID_MESSAGE_BODY");
  assert.equal(validateMessage({ id, body: "hi" }, me).error.code, "INVALID_DESTINATION");
  assert.equal(validateMessage({ id, recipientId: other, groupId: other, body: "hi" }, me).error.code, "INVALID_DESTINATION");
  assert.equal(validateMessage({ id, recipientId: me, body: "hi" }, me).error.code, "INVALID_DESTINATION");
});

test("encodeMessage converts a database row to the shared message format", () => {
  const row = { sequence: 7, id: "m1", sender_id: "a", recipient_id: "b", group_id: null, body: "hi", created_at: 123 };

  assert.deepEqual(encodeMessage(row), {
    cursor: 7,
    id: "m1",
    senderId: "a",
    recipientId: "b",
    groupId: null,
    body: "hi",
    createdAt: 123,
    deliveryStatus: "sent"
  });
});
