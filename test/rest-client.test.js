const assert = require("node:assert/strict");
const test = require("node:test");

const RestChatClient = require("../public/rest-client");

test("sends authenticated JSON message requests with same-origin credentials", async () => {
  let requestUrl;
  let requestOptions;
  const client = new RestChatClient(
    async (url, options) => {
      requestUrl = url;
      requestOptions = options;
      return new Response(JSON.stringify({ message: { id: "message-id" } }), {
        status: 201,
        headers: { "content-type": "application/json" }
      });
    },
    "/api"
  );

  const message = {
    id: "c04e5749-e987-47ed-a4a0-ddb53f5c2ae3",
    recipientId: "a0b1c2d3-e4f5-4678-9123-456789abcdef",
    body: "Hello"
  };
  await client.sendMessage(message);

  assert.equal(requestUrl, "/api/messages");
  assert.equal(requestOptions.method, "POST");
  assert.equal(requestOptions.credentials, "same-origin");
  assert.equal(requestOptions.headers["content-type"], "application/json");
  assert.deepEqual(JSON.parse(requestOptions.body), message);
});

test("encodes history and polling cursors as query parameters", async () => {
  const requests = [];
  const client = new RestChatClient(async (url) => {
    requests.push(url);
    return new Response(JSON.stringify({ messages: [], nextCursor: 8 }), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
  });

  await client.history({ with: "user id", after: 4, limit: 25 });
  await client.poll(8, { timeoutMs: 1200 });

  assert.match(requests[0], /^\/api\/messages\?/);
  assert.equal(new URL(requests[0], "http://localhost").searchParams.get("with"), "user id");
  assert.equal(new URL(requests[0], "http://localhost").searchParams.get("after"), "4");
  assert.equal(new URL(requests[1], "http://localhost").searchParams.get("after"), "8");
  assert.equal(new URL(requests[1], "http://localhost").searchParams.get("timeoutMs"), "1200");
});

test("surfaces API errors with their status and code", async () => {
  const client = new RestChatClient(async () => {
    return new Response(
      JSON.stringify({ error: { code: "AUTH_REQUIRED", message: "Please log in." } }),
      { status: 401, headers: { "content-type": "application/json" } }
    );
  });

  await assert.rejects(client.currentUser(), (error) => {
    assert.equal(error.status, 401);
    assert.equal(error.code, "AUTH_REQUIRED");
    assert.equal(error.message, "Please log in.");
    return true;
  });
});

test("creates UUID message IDs accepted by the messaging endpoint", () => {
  const client = new RestChatClient(async () => {});

  assert.match(
    client.createMessageId(),
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
  );
});
