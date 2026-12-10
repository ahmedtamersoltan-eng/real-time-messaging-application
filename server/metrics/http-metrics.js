const { createHash } = require("node:crypto");

const { hashSessionToken, SESSION_COOKIE_NAME } = require("../auth/session");

const ACTIVE_WINDOW_MS = 3000;

// Longer than this means the recipient was offline, so it is not counted as latency.
const MAX_DELIVERY_LATENCY_MS = 60000;
const ACK_PATH = /^\/api\/messages\/([^/]+)\/ack$/;

// Size of the request line and headers, since HTTP headers are part of REST's cost.
function requestHeaderBytes(req) {
  let size = Buffer.byteLength(`${req.method} ${req.originalUrl} HTTP/${req.httpVersion}\r\n`);
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    size += Buffer.byteLength(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`);
  }
  return size + 2;
}

function chunkBytes(chunk, encoding) {
  if (!chunk) {
    return 0;
  }
  return Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk, encoding);
}

// deliveredOver(userId) says which protocol a recipient uses, so delivery latency goes in the right column.
function createHttpMetrics(metrics, db, { now = Date.now, deliveredOver = () => "rest" } = {}) {
  const clients = new Map();

  const findSessionUser = db.prepare(
    "SELECT user_id FROM sessions WHERE token_hash = ? AND expires_at > ?"
  );
  const findPendingDelivery = db.prepare(`
    SELECT m.created_at AS createdAt, d.status
    FROM messages m
    JOIN delivery_status d ON d.message_id = m.id
    WHERE m.id = ? AND d.user_id = ?
  `);

  function clientKey(req) {
    const token = req.cookies && req.cookies[SESSION_COOKIE_NAME];
    if (token) {
      return createHash("sha256").update(token).digest("hex").slice(0, 16);
    }
    return `ip:${req.ip}`;
  }

  // A client is connected while it has a long poll open or finished one in the last 3 s.
  // Only polls count, so WebSocket users' other REST requests don't count as REST connections.
  function refreshActiveConnections() {
    const cutoff = now() - ACTIVE_WINDOW_MS;
    let active = 0;
    for (const [key, client] of clients) {
      if (client.openPolls > 0 || client.lastPoll >= cutoff) {
        active += 1;
      } else if (client.lastPoll < cutoff - 60000) {
        clients.delete(key);
      }
    }
    metrics.setActiveConnections("rest", active);
    return active;
  }

  // Before an ack runs, look up when the message was saved.
  function pendingDeliveryFor(req, messageId) {
    const token = req.cookies && req.cookies[SESSION_COOKIE_NAME];
    if (!token) {
      return null;
    }
    const session = findSessionUser.get(hashSessionToken(token), now());
    if (!session) {
      return null;
    }
    const row = findPendingDelivery.get(messageId, session.user_id);
    return row && row.status !== "delivered" ? { ...row, userId: session.user_id } : null;
  }

  // Measures every /api request on its way in and out, without changing any route.
  function middleware(req, res, next) {
    const path = req.originalUrl.split("?")[0];

    if (!path.startsWith("/api/") || path.startsWith("/api/metrics")) {
      return next();
    }

    const startedAt = now();
    const key = clientKey(req);
    const client = clients.get(key) || { openPolls: 0, lastPoll: 0 };
    clients.set(key, client);

    const isPoll = req.method === "GET" && path === "/api/messages/poll";
    const isSend = req.method === "POST" && path === "/api/messages";
    const ackMatch = req.method === "POST" ? path.match(ACK_PATH) : null;
    const pendingDelivery = ackMatch ? pendingDeliveryFor(req, decodeURIComponent(ackMatch[1])) : null;

    if (isPoll) {
      client.openPolls += 1;
      refreshActiveConnections();
    }

    let bodyBytesOut = 0;
    const originalWrite = res.write;
    const originalEnd = res.end;
    // Count the response body as it is written.
    res.write = function countedWrite(chunk, encoding, ...rest) {
      bodyBytesOut += chunkBytes(chunk, typeof encoding === "string" ? encoding : undefined);
      return originalWrite.call(this, chunk, encoding, ...rest);
    };
    res.end = function countedEnd(chunk, encoding, ...rest) {
      if (typeof chunk !== "function") {
        bodyBytesOut += chunkBytes(chunk, typeof encoding === "string" ? encoding : undefined);
      }
      return originalEnd.call(this, chunk, encoding, ...rest);
    };

    let done = false;
    function finish() {
      if (done) {
        return;
      }
      done = true;
      const finishedAt = now();

      const bytesIn = requestHeaderBytes(req) + (Number(req.headers["content-length"]) || 0);

      const bytesOut = Buffer.byteLength(res._header || "") + bodyBytesOut;
      metrics.recordBytes("rest", bytesIn, bytesOut);
      metrics.recordRequest("rest");

      if (isSend && (res.statusCode === 201 || res.statusCode === 200)) {
        if (res.statusCode === 201) {
          metrics.recordMessage("rest");
        }
        metrics.recordLatency("rest", "send", finishedAt - startedAt);
      }

      if (pendingDelivery && res.statusCode === 200) {
        const latency = finishedAt - pendingDelivery.createdAt;
        if (latency <= MAX_DELIVERY_LATENCY_MS) {
          metrics.recordLatency(deliveredOver(pendingDelivery.userId), "delivery", latency);
        }
      }

      if (isPoll) {
        client.openPolls = Math.max(0, client.openPolls - 1);
        client.lastPoll = finishedAt;
      }
      refreshActiveConnections();
    }

    res.on("finish", finish);
    res.on("close", finish);
    return next();
  }

  return { middleware, refreshActiveConnections };
}

module.exports = { createHttpMetrics, ACTIVE_WINDOW_MS };
