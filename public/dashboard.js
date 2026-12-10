(function startDashboard() {
  "use strict";

  const REFRESH_MS = 1000;
  const SVG_NS = "http://www.w3.org/2000/svg";
  const PROTOCOLS = [
    { id: "rest", label: "REST" },
    { id: "ws", label: "WebSocket" }
  ];

  const el = {
    liveDot: document.querySelector("#live-dot"),
    liveText: document.querySelector("#live-text"),
    uptime: document.querySelector("#uptime"),
    reset: document.querySelector("#reset-button"),
    totalsBody: document.querySelector("#totals-body"),
    tooltip: document.querySelector("#tooltip")
  };

  let latest = null;
  let hover = null;

  function formatBytes(bytes) {
    if (bytes < 1024) {
      return `${Math.round(bytes)} B`;
    }
    if (bytes < 1024 * 1024) {
      return `${(bytes / 1024).toFixed(1)} KB`;
    }
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }

  function formatNumber(value) {
    return Number.isInteger(value) ? String(value) : value.toFixed(1);
  }

  function formatMs(value) {
    return value === null || value === undefined ? "–" : `${value} ms`;
  }

  function formatUptime(ms) {
    const seconds = Math.floor(ms / 1000);
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = seconds % 60;
    return h ? `${h}h ${m}m` : m ? `${m}m ${s}s` : `${s}s`;
  }

  function make(tag, className, text) {
    const node = document.createElement(tag);
    if (className) {
      node.className = className;
    }
    if (text !== undefined) {
      node.textContent = text;
    }
    return node;
  }

  function svg(tag, attributes = {}) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [name, value] of Object.entries(attributes)) {
      node.setAttribute(name, value);
    }
    return node;
  }

  function tile(label, value, detail) {
    const box = make("div", "tile");
    box.append(make("span", "tile-label", label), make("span", "tile-value", value));
    if (detail) {
      box.append(make("span", "tile-detail", detail));
    }
    return box;
  }

  // STAT TILES
  function renderTiles(snapshot) {
    for (const { id } of PROTOCOLS) {
      const data = snapshot.protocols[id];
      const card = document.querySelector(`.protocol-card[data-protocol="${id}"]`);
      const waiting = card.querySelector(".waiting");
      const idle = !data.reporting;

      card.classList.toggle("idle", idle);
      if (id === "rest") {
        waiting.textContent = "No chat traffic yet. Log in and send a message.";
      }
      waiting.hidden = !idle;

      const delivery = data.latency.delivery;
      const connectionDetail =
        id === "rest"
          ? `${formatNumber(data.requestsPerSec)} HTTP requests/s`
          : `${data.totalConnections} opened`;

      card.querySelector(".tiles").replaceChildren(
        tile("Active connections", String(data.activeConnections), connectionDetail),
        tile("Messages / sec", formatNumber(data.messagesPerSec), `${data.totals.messages} total`),
        tile(
          "Bytes / sec",
          formatBytes(data.bytesInPerSec + data.bytesOutPerSec),
          `in ${formatBytes(data.bytesInPerSec)} · out ${formatBytes(data.bytesOutPerSec)}`
        ),
        tile(
          "Delivery latency (avg)",
          formatMs(delivery.avgMs),
          delivery.count ? `p95 ${formatMs(delivery.p95Ms)} · ${delivery.count} samples` : "no samples yet"
        )
      );
    }
  }

  const CHARTS = [
    {
      id: "chart-messages",
      legend: "messages",
      value: (point) => point.messages,
      format: formatNumber
    },
    {
      id: "chart-bytes",
      legend: "bytes",
      value: (point) => point.bytesIn + point.bytesOut,
      format: (v) => `${formatBytes(v)}/s`,
      bytes: true
    }
  ];

  // Round top for the y axis (1, 2, 5, 10...) so gridlines land on round numbers.
  function niceMax(value, bytes = false) {
    if (value <= 0) {
      return bytes ? 1024 : 1;
    }

    const unit = bytes ? (value >= 1024 * 1024 ? 1024 * 1024 : 1024) : 1;
    const scaled = value / unit;
    const power = 10 ** Math.floor(Math.log10(scaled));
    const step = [1, 2, 5, 10].find((n) => n * power >= scaled);
    return step * power * unit;
  }

  function visibleSeries(snapshot) {
    return PROTOCOLS.filter(({ id }) => id === "rest" || snapshot.protocols[id].reporting);
  }

  function renderLegend(chart, series) {
    const legend = document.querySelector(`[data-legend-for="${chart.legend}"]`);
    legend.replaceChildren(
      ...PROTOCOLS.map(({ id, label }) => {
        const item = make("span");
        const shown = series.some((s) => s.id === id);
        item.append(make("span", `key ${id}`), document.createTextNode(shown ? label : `${label} (no data yet)`));
        return item;
      })
    );
  }

  // LINE CHARTS (drawn as SVG, no chart library)
  function renderChart(chart, snapshot) {
    const container = document.getElementById(chart.id);
    const width = container.clientWidth;
    const height = container.clientHeight;
    const series = visibleSeries(snapshot).map(({ id, label }) => ({
      id,
      label,
      values: snapshot.protocols[id].history.map(chart.value)
    }));

    const longestLabel = Math.max(
      ...series.map((s) => `${s.label} ${chart.format(s.values[s.values.length - 1])}`.length)
    );
    const margin = { top: 10, right: 16 + longestLabel * 6.5, bottom: 22, left: 60 };
    const plotW = Math.max(10, width - margin.left - margin.right);
    const plotH = Math.max(10, height - margin.top - margin.bottom);
    renderLegend(chart, series);

    const count = series[0].values.length;
    const top = niceMax(Math.max(...series.flatMap((s) => s.values)), chart.bytes);
    const x = (i) => margin.left + (i / (count - 1)) * plotW;
    const y = (v) => margin.top + plotH - (v / top) * plotH;

    const root = svg("svg", { viewBox: `0 0 ${width} ${height}`, role: "img" });
    root.setAttribute(
      "aria-label",
      `${chart.legend} per second for the last 60 seconds. Exact values are in the table below.`
    );

    for (const fraction of [0, 0.5, 1]) {
      const value = top * fraction;
      root.append(
        svg("line", { class: "grid-line", x1: margin.left, x2: margin.left + plotW, y1: y(value), y2: y(value) })
      );
      const label = svg("text", { class: "axis-label", x: margin.left - 6, y: y(value) + 4, "text-anchor": "end" });
      label.textContent = chart.format(value);
      root.append(label);
    }

    for (const [index, text] of [[0, "−60 s"], [Math.floor((count - 1) / 2), "−30 s"], [count - 1, "now"]]) {
      const label = svg("text", {
        class: "axis-label",
        x: x(index),
        y: height - 4,
        "text-anchor": index === 0 ? "start" : index === count - 1 ? "end" : "middle"
      });
      label.textContent = text;
      root.append(label);
    }

    for (const s of series) {
      const d = s.values.map((v, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(" ");
      root.append(svg("path", { class: `series ${s.id}`, d }));
      const last = s.values[count - 1];
      root.append(svg("circle", { class: `end-dot ${s.id}`, cx: x(count - 1), cy: y(last), r: 4 }));
    }

    const ends = series
      .map((s) => ({ s, y: y(s.values[count - 1]) }))
      .sort((a, b) => a.y - b.y);
    for (let i = 1; i < ends.length; i += 1) {
      ends[i].y = Math.max(ends[i].y, ends[i - 1].y + 14);
    }
    for (const end of ends) {
      const label = svg("text", { class: "end-label", x: x(count - 1) + 8, y: end.y + 4 });
      label.textContent = `${end.s.label} ${chart.format(end.s.values[count - 1])}`;
      root.append(label);
    }

    if (hover && hover.chartId === chart.id) {
      const index = Math.min(count - 1, Math.max(0, hover.index));
      root.append(svg("line", { class: "crosshair", x1: x(index), x2: x(index), y1: margin.top, y2: margin.top + plotH }));
      showTooltip(chart, series, index, count);
    }

    const hit = svg("rect", { class: "hit-area", x: margin.left, y: margin.top, width: plotW, height: plotH });
    hit.addEventListener("pointermove", (event) => {
      const box = root.getBoundingClientRect();
      const scale = width / box.width;
      const px = (event.clientX - box.left) * scale;
      hover = {
        chartId: chart.id,
        index: Math.round(((px - margin.left) / plotW) * (count - 1)),
        x: event.clientX,
        y: event.clientY
      };
      renderCharts();
    });
    hit.addEventListener("pointerleave", () => {
      hover = null;
      el.tooltip.hidden = true;
      renderCharts();
    });
    root.append(hit);

    container.replaceChildren(root);
  }

  function showTooltip(chart, series, index, count) {
    const secondsAgo = count - 1 - index;
    const title = make("div", "tooltip-title", secondsAgo === 0 ? "now" : `${secondsAgo} s ago`);
    const rows = series.map((s) => {
      const row = make("div", "tooltip-row");

      row.append(make("span", `key ${s.id}`), make("strong", "", chart.format(s.values[index])), document.createTextNode(s.label));
      return row;
    });
    el.tooltip.replaceChildren(title, ...rows);
    el.tooltip.hidden = false;

    const left = Math.min(hover.x + 14, window.innerWidth - el.tooltip.offsetWidth - 8);
    el.tooltip.style.left = `${left}px`;
    el.tooltip.style.top = `${hover.y + 14}px`;
  }

  function renderCharts() {
    if (latest) {
      CHARTS.forEach((chart) => renderChart(chart, latest));
    }
  }

  // TOTALS TABLE
  function renderTable(snapshot) {
    const rest = snapshot.protocols.rest;
    const ws = snapshot.protocols.ws;
    const perMessage = (p) =>
      p.totals.messages ? formatBytes((p.totals.bytesIn + p.totals.bytesOut) / p.totals.messages) : "–";
    const cell = (p, text) => (p.reporting ? text : "–");

    const rows = [
      ["Active connections", String(rest.activeConnections), cell(ws, String(ws.activeConnections))],
      ["Connections opened", "–", cell(ws, String(ws.totalConnections))],
      ["Messages sent", String(rest.totals.messages), cell(ws, String(ws.totals.messages))],
      ["HTTP requests", String(rest.totals.requests), "–"],
      ["Bytes in", formatBytes(rest.totals.bytesIn), cell(ws, formatBytes(ws.totals.bytesIn))],
      ["Bytes out", formatBytes(rest.totals.bytesOut), cell(ws, formatBytes(ws.totals.bytesOut))],
      ["Traffic per message (in + out)", perMessage(rest), cell(ws, perMessage(ws))],
      ["Delivery latency avg", formatMs(rest.latency.delivery.avgMs), cell(ws, formatMs(ws.latency.delivery.avgMs))],
      ["Delivery latency median", formatMs(rest.latency.delivery.p50Ms), cell(ws, formatMs(ws.latency.delivery.p50Ms))],
      ["Delivery latency p95", formatMs(rest.latency.delivery.p95Ms), cell(ws, formatMs(ws.latency.delivery.p95Ms))],
      ["Send time avg", formatMs(rest.latency.send.avgMs), cell(ws, formatMs(ws.latency.send.avgMs))],
      ["Send time p95", formatMs(rest.latency.send.p95Ms), cell(ws, formatMs(ws.latency.send.p95Ms))]
    ];

    el.totalsBody.replaceChildren(
      ...rows.map((values) => {
        const tr = document.createElement("tr");
        values.forEach((value, i) => {
          const td = document.createElement(i === 0 ? "th" : "td");
          if (i === 0) {
            td.scope = "row";
          }
          td.textContent = value;
          tr.append(td);
        });
        return tr;
      })
    );
  }

  function setLive(ok) {
    el.liveDot.classList.toggle("ok", ok);
    el.liveDot.classList.toggle("down", !ok);
    el.liveText.textContent = ok ? "Live, updates every second" : "Can't reach the server";
  }

  // Reads /api/metrics and redraws everything, once a second.
  async function refresh() {
    try {
      const response = await fetch("/api/metrics", { cache: "no-store" });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      latest = await response.json();
      setLive(true);
      el.uptime.textContent = formatUptime(latest.uptimeMs);
      renderTiles(latest);
      renderCharts();
      renderTable(latest);
    } catch (error) {
      console.warn("Metrics refresh failed:", error);
      setLive(false);
    }
  }

  el.reset.addEventListener("click", async () => {
    el.reset.disabled = true;
    try {
      await fetch("/api/metrics/reset", { method: "POST" });
      await refresh();
    } finally {
      el.reset.disabled = false;
    }
  });
  window.addEventListener("resize", renderCharts);

  refresh();
  setInterval(refresh, REFRESH_MS);
})();
