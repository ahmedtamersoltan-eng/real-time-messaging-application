const PROTOCOLS = ["rest", "ws"];
const HISTORY_SECONDS = 60;
const RATE_WINDOW_SECONDS = 5;
const LATENCY_SAMPLES = 500;

function createProtocolStats() {
  return {
    reporting: false,
    activeConnections: 0,
    totalConnections: 0,
    totals: { messages: 0, bytesIn: 0, bytesOut: 0, requests: 0 },
    buckets: new Map(),
    latency: { delivery: [], send: [] }
  };
}

// Average, median, 95th percentile and max of a list of latencies.
function summarize(samples) {
  if (!samples.length) {
    return { count: 0, avgMs: null, p50Ms: null, p95Ms: null, maxMs: null };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const pick = (fraction) => sorted[Math.min(sorted.length - 1, Math.floor(fraction * sorted.length))];
  const total = sorted.reduce((sum, value) => sum + value, 0);
  return {
    count: sorted.length,
    avgMs: Math.round(total / sorted.length),
    p50Ms: pick(0.5),
    p95Ms: pick(0.95),
    maxMs: sorted[sorted.length - 1]
  };
}

// One store of live numbers for each protocol (rest and ws).
function createMetrics({ now = Date.now } = {}) {
  const startedAt = now();
  const stats = Object.fromEntries(PROTOCOLS.map((p) => [p, createProtocolStats()]));

  function protocolStats(protocol) {
    const entry = stats[protocol];
    if (!entry) {
      throw new Error(`Unknown protocol "${protocol}". Use one of: ${PROTOCOLS.join(", ")}`);
    }
    entry.reporting = true;
    return entry;
  }

  // Events are counted per second; the last 60 seconds are kept.
  function currentBucket(entry) {
    const second = Math.floor(now() / 1000);
    let bucket = entry.buckets.get(second);
    if (!bucket) {
      bucket = { messages: 0, bytesIn: 0, bytesOut: 0, requests: 0 };
      entry.buckets.set(second, bucket);
      for (const key of entry.buckets.keys()) {
        if (key <= second - HISTORY_SECONDS) {
          entry.buckets.delete(key);
        }
      }
    }
    return bucket;
  }

  function add(protocol, field, amount) {
    const entry = protocolStats(protocol);
    entry.totals[field] += amount;
    currentBucket(entry)[field] += amount;
  }

  const api = {
    PROTOCOLS,

    // Called by the WebSocket server when a socket connects.
    connectionOpened(protocol) {
      const entry = protocolStats(protocol);
      entry.activeConnections += 1;
      entry.totalConnections += 1;
    },

    connectionClosed(protocol) {
      const entry = protocolStats(protocol);
      entry.activeConnections = Math.max(0, entry.activeConnections - 1);
    },

    // REST has no permanent connection, so its count is set from outside.
    setActiveConnections(protocol, count) {
      protocolStats(protocol).activeConnections = count;
    },

    recordMessage(protocol, count = 1) {
      add(protocol, "messages", count);
    },

    recordRequest(protocol) {
      add(protocol, "requests", 1);
    },

    recordBytes(protocol, bytesIn = 0, bytesOut = 0) {
      if (bytesIn) {
        add(protocol, "bytesIn", bytesIn);
      }
      if (bytesOut) {
        add(protocol, "bytesOut", bytesOut);
      }
      protocolStats(protocol);
    },

    recordLatency(protocol, kind, ms) {
      const list = protocolStats(protocol).latency[kind];
      if (!list) {
        throw new Error(`Unknown latency kind "${kind}". Use "delivery" or "send".`);
      }
      if (!Number.isFinite(ms) || ms < 0) {
        return;
      }
      list.push(Math.round(ms));
      if (list.length > LATENCY_SAMPLES) {
        list.shift();
      }
    },

    // Everything the dashboard needs, as plain JSON.
    snapshot() {
      const nowMs = now();
      const thisSecond = Math.floor(nowMs / 1000);
      const protocols = {};

      for (const protocol of PROTOCOLS) {
        const entry = stats[protocol];

        const history = [];
        for (let second = thisSecond - HISTORY_SECONDS; second < thisSecond; second += 1) {
          const bucket = entry.buckets.get(second);
          history.push({
            t: second * 1000,
            messages: bucket ? bucket.messages : 0,
            bytesIn: bucket ? bucket.bytesIn : 0,
            bytesOut: bucket ? bucket.bytesOut : 0,
            requests: bucket ? bucket.requests : 0
          });
        }
        const recent = history.slice(-RATE_WINDOW_SECONDS);
        const perSecond = (field) =>
          Math.round((recent.reduce((sum, b) => sum + b[field], 0) / RATE_WINDOW_SECONDS) * 10) / 10;

        protocols[protocol] = {
          reporting: entry.reporting,
          activeConnections: entry.activeConnections,
          totalConnections: entry.totalConnections,
          messagesPerSec: perSecond("messages"),
          bytesInPerSec: perSecond("bytesIn"),
          bytesOutPerSec: perSecond("bytesOut"),
          requestsPerSec: perSecond("requests"),
          totals: { ...entry.totals },
          latency: {
            delivery: summarize(entry.latency.delivery),
            send: summarize(entry.latency.send)
          },
          history
        };
      }

      return {
        generatedAt: nowMs,
        uptimeMs: nowMs - startedAt,
        rateWindowSeconds: RATE_WINDOW_SECONDS,
        protocols
      };
    },

    reset() {
      for (const protocol of PROTOCOLS) {
        const fresh = createProtocolStats();

        fresh.activeConnections = stats[protocol].activeConnections;
        fresh.totalConnections = fresh.activeConnections;
        fresh.reporting = stats[protocol].reporting;
        stats[protocol] = fresh;
      }
    }
  };

  return api;
}

module.exports = { createMetrics, summarize, PROTOCOLS };
