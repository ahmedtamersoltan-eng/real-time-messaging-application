const assert = require("node:assert/strict");
const test = require("node:test");

const RestChatClient = require("../public/rest-client");

function recordingClient() {
  const requests = [];
  const client = new RestChatClient(async (url, options) => {
    requests.push({ url, method: options.method });
    return new Response(JSON.stringify({}), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
  }, "/api");
  return { client, requests };
}

test("listUsers reads GET /api/users", async () => {
  const { client, requests } = recordingClient();
  await client.listUsers();
  assert.deepEqual(requests, [{ url: "/api/users", method: "GET" }]);
});

test("onlineUsers reads GET /api/users/online", async () => {
  const { client, requests } = recordingClient();
  await client.onlineUsers();
  assert.deepEqual(requests, [{ url: "/api/users/online", method: "GET" }]);
});

test("acknowledge posts to the message's ack route", async () => {
  const { client, requests } = recordingClient();
  await client.acknowledge("c04e5749-e987-47ed-a4a0-ddb53f5c2ae3");
  assert.deepEqual(requests, [
    { url: "/api/messages/c04e5749-e987-47ed-a4a0-ddb53f5c2ae3/ack", method: "POST" }
  ]);
});

test("group methods call the /api/groups routes", async () => {
  const { client, requests } = recordingClient();
  const groupId = "a0b1c2d3-e4f5-4678-9123-456789abcdef";
  const userId = "c04e5749-e987-47ed-a4a0-ddb53f5c2ae3";

  await client.listGroups();
  await client.createGroup("Study group");
  await client.groupMembers(groupId);
  await client.addGroupMember(groupId, userId);
  await client.leaveGroup(groupId);

  assert.deepEqual(requests, [
    { url: "/api/groups", method: "GET" },
    { url: "/api/groups", method: "POST" },
    { url: `/api/groups/${groupId}/members`, method: "GET" },
    { url: `/api/groups/${groupId}/members`, method: "POST" },
    { url: `/api/groups/${groupId}/members/me`, method: "DELETE" }
  ]);
});
