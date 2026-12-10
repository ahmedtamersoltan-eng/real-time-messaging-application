const express = require("express");

const { createMetrics } = require("./metrics");
const { createHttpMetrics } = require("./http-metrics");
const { attachSocketMetrics } = require("./socket-metrics");

// One shared instance, so REST and WebSocket add to the same numbers.
const metrics = createMetrics();

function createMetricsRouter(metricsStore, httpMetrics) {
  const router = express.Router();

  router.get("/", (req, res) => {
    if (httpMetrics) {
      httpMetrics.refreshActiveConnections();
    }
    res.set("cache-control", "no-store");
    return res.json(metricsStore.snapshot());
  });

  router.post("/reset", (req, res) => {
    metricsStore.reset();
    return res.status(204).end();
  });

  return router;
}

module.exports = { metrics, createMetrics, createHttpMetrics, createMetricsRouter, attachSocketMetrics };
