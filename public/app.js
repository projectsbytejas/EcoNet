import { createLineParser } from "./serial-parser.js";
import { forecast, describeForecast } from "./forecast.js";
import { createAlertTracker } from "./alerts.js";
import { createMap, describeLocation } from "./map.js";

// ---------------- Settings ----------------
const MAX_POINTS = 120;     // points kept on each chart (~4 min at 2 s)
const STALE_MS = 10000;     // no reading for this long => "Waiting for data"
const POLL_MS = 2000;       // server feed refresh
const BAUD_RATE = 115200;   // matches Serial.begin() in EcoNet.ino

const $ = (id) => document.getElementById(id);

const METRICS = {
  temperature: { unit: "°C", decimals: 1 },
  humidity: { unit: "%", decimals: 0 },
  aqi: { unit: "AQI", decimals: 0, thresholds: [100, 150] },
};

const STATUS_INFO = {
  SAFE: { cls: "safe", label: "Safe", desc: "Conditions are within the safe range." },
  MODERATE: { cls: "moderate", label: "Moderate", desc: "Heat, humidity or air quality is elevated. Keep an eye on it." },
  ALERT: { cls: "alert", label: "Alert", desc: "Unsafe conditions detected. Take action now." },
};

const ICONS = {
  SAFE: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5 10 17l9-10"/></svg>',
  MODERATE: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4 2.5 20h19L12 4Z"/><path d="M12 10v4.5M12 17.5v.01"/></svg>',
  ALERT: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7.5v5.5M12 16.5v.01"/></svg>',
  NONE: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M5 12h14"/></svg>',
};

const state = {
  mode: "server",
  readings: [],
  last: null,
  modelVersion: null,
  serverError: false,
  usb: { port: null, reader: null, keepReading: false },
  poll: { timer: null, lastTs: null },
  nodes: [],          // latest reading of every node the server knows (server feed only)
  node: null,         // node shown in the cards and charts
  simNotice: false,
  savedLoc: {},       // USB mode: positions the server has saved, by node id
  locMessage: "",     // feedback under the map (errors, hints)
  testAlert: null,    // the "Test alert" banner while it is showing
  alertMsg: "",       // feedback in the alert bar (permission problems)
  log: [],
};

const SIM_NOTICE = "Receiving simulated readings, which are hidden. Flash the firmware with USE_REAL_SENSORS 1, or untick “Real sensors only”.";

// ---------------- Helpers ----------------
const fmt = (v, d) => (Number.isFinite(v) ? v.toFixed(d) : "—");
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const timeOf = (ts) => new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });

function aqiBand(aqi) {
  if (aqi <= 50) return "Good";
  if (aqi <= 100) return "Moderate";
  if (aqi <= 150) return "Unhealthy for some";
  if (aqi <= 200) return "Unhealthy";
  return "Very unhealthy";
}

function showNotice(message) {
  const el = $("notice");
  el.textContent = message || "";
  el.hidden = !message;
}

function logLine(text) {
  state.log.push(`${timeOf(Date.now())}  ${text}`);
  if (state.log.length > 80) state.log.shift();
  const pre = $("serial-log");
  pre.textContent = state.log.join("\n");
  pre.scrollTop = pre.scrollHeight;
}

// ---------------- Chart ----------------
const cssVar = (el, name) => getComputedStyle(el).getPropertyValue(name).trim();

// "#RRGGBB" + alpha (0-1) -> rgba(), so the area fill can fade out
function withAlpha(hex, a) {
  const m = /^#([0-9a-f]{6})$/i.exec(hex);
  if (!m) return hex;
  const n = parseInt(m[1], 16);
  return `rgba(${n >> 16}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
}

class LineChart {
  constructor(container, { unit, decimals, thresholds = [] }) {
    this.container = container;
    this.canvas = container.querySelector("canvas");
    this.tip = container.querySelector(".tooltip");
    this.ctx = this.canvas.getContext("2d");
    this.unit = unit;
    this.decimals = decimals;
    this.thresholds = thresholds;
    this.points = [];
    this.hover = null;

    new ResizeObserver(() => this.draw()).observe(this.canvas);
    this.canvas.addEventListener("pointermove", (e) => this.onMove(e));
    this.canvas.addEventListener("pointerleave", () => { this.hover = null; this.draw(); });
  }

  setData(points) {
    this.points = points;
    this.draw();
  }

  geometry() {
    const w = this.canvas.clientWidth;
    const h = this.canvas.clientHeight;
    const pad = { l: 34, r: 10, t: 26, b: 22 };
    const values = this.points.map((p) => p.v);
    let min = Math.min(...values);
    let max = Math.max(...values);
    if (min === max) { min -= 1; max += 1; }
    const span = max - min;
    min = Math.floor(min - span * 0.15);
    max = Math.ceil(max + span * 0.15);
    const n = this.points.length;
    const x = (i) => pad.l + (n <= 1 ? (w - pad.l - pad.r) : (i / (n - 1)) * (w - pad.l - pad.r));
    const y = (v) => pad.t + (1 - (v - min) / (max - min)) * (h - pad.t - pad.b);
    return { w, h, pad, min, max, x, y };
  }

  onMove(e) {
    if (this.points.length < 2) return;
    const rect = this.canvas.getBoundingClientRect();
    const { w, pad } = this.geometry();
    const px = e.clientX - rect.left;
    const ratio = (px - pad.l) / (w - pad.l - pad.r);
    this.hover = Math.max(0, Math.min(this.points.length - 1, Math.round(ratio * (this.points.length - 1))));
    this.draw();
  }

  draw() {
    const { canvas, ctx, container } = this;
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (!w || !h) return;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    // colours come from the stylesheet, so light and dark mode both work
    const series = cssVar(container, "--series") || "#1B6B4F";
    const grid = cssVar(container, "--grid") || "#D9E2DC";
    const muted = cssVar(container, "--muted") || "#62766D";
    const ink = cssVar(container, "--ink") || "#12231D";
    const surface = cssVar(container, "--surface") || "#FFFFFF";
    const font = getComputedStyle(container).fontFamily;

    if (this.points.length === 0) {
      ctx.fillStyle = muted;
      ctx.font = `13px ${font}`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText("Waiting for readings…", w / 2, h / 2);
      this.tip.hidden = true;
      return;
    }

    const g = this.geometry();
    const bottom = g.h - g.pad.b;

    // grid + y labels
    ctx.font = `11px ${font}`;
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    for (let i = 0; i <= 2; i++) {
      const v = g.min + ((g.max - g.min) * i) / 2;
      const yy = Math.round(g.y(v)) + 0.5;
      ctx.strokeStyle = grid;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(g.pad.l, yy);
      ctx.lineTo(g.w - g.pad.r, yy);
      ctx.stroke();
      ctx.fillStyle = muted;
      ctx.fillText(String(Math.round(v)), g.pad.l - 8, yy);
    }

    // reference lines (AQI 100 / 150), only when they fall inside the visible range
    ctx.setLineDash([4, 4]);
    for (const t of this.thresholds) {
      if (t <= g.min || t >= g.max) continue;
      const yy = Math.round(g.y(t)) + 0.5;
      ctx.strokeStyle = muted;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(g.pad.l, yy);
      ctx.lineTo(g.w - g.pad.r, yy);
      ctx.stroke();
      ctx.fillStyle = muted;
      ctx.textAlign = "right";
      ctx.fillText(String(t), g.w - g.pad.r, yy - 7);
    }
    ctx.setLineDash([]);

    // area under the line
    const area = ctx.createLinearGradient(0, g.pad.t, 0, bottom);
    area.addColorStop(0, withAlpha(series, 0.28));
    area.addColorStop(1, withAlpha(series, 0));
    ctx.beginPath();
    this.points.forEach((p, i) => {
      const px = g.x(i), py = g.y(p.v);
      if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
    });
    ctx.lineTo(g.x(this.points.length - 1), bottom);
    ctx.lineTo(g.x(0), bottom);
    ctx.closePath();
    ctx.fillStyle = area;
    ctx.fill();

    // line
    ctx.strokeStyle = series;
    ctx.lineWidth = 2.5;
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    ctx.beginPath();
    this.points.forEach((p, i) => {
      const px = g.x(i), py = g.y(p.v);
      if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
    });
    ctx.stroke();

    // time labels under the first and last point
    ctx.font = `11px ${font}`;
    ctx.fillStyle = muted;
    ctx.textBaseline = "alphabetic";
    ctx.textAlign = "left";
    ctx.fillText(timeOf(this.points[0].t), g.pad.l, g.h - 4);
    ctx.textAlign = "right";
    ctx.fillText(timeOf(this.points[this.points.length - 1].t), g.w - g.pad.r, g.h - 4);

    // latest point marker with a surface-coloured ring
    const lastIndex = this.points.length - 1;
    this.dot(g.x(lastIndex), g.y(this.points[lastIndex].v), series, surface);

    // hover crosshair + tooltip
    if (this.hover !== null && this.points[this.hover]) {
      const p = this.points[this.hover];
      const hx = g.x(this.hover);
      ctx.strokeStyle = muted;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(Math.round(hx) + 0.5, g.pad.t);
      ctx.lineTo(Math.round(hx) + 0.5, bottom);
      ctx.stroke();
      this.dot(hx, g.y(p.v), ink, surface);

      this.tip.innerHTML = `${fmt(p.v, this.decimals)} ${this.unit}<span class="t">${timeOf(p.t)}</span>`;
      this.tip.hidden = false;
      const half = this.tip.offsetWidth / 2;
      this.tip.style.left = `${Math.max(half, Math.min(g.w - half, hx))}px`;
    } else {
      this.tip.hidden = true;
    }
  }

  dot(x, y, color, ring) {
    const { ctx } = this;
    ctx.beginPath();
    ctx.arc(x, y, 6, 0, Math.PI * 2);
    ctx.fillStyle = ring;
    ctx.fill();
    ctx.beginPath();
    ctx.arc(x, y, 4, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
  }
}

const charts = {};
document.querySelectorAll(".chart").forEach((el) => {
  const key = el.dataset.metric;
  charts[key] = new LineChart(el, METRICS[key]);
});

// redraw when the system switches between light and dark
window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
  Object.values(charts).forEach((c) => c.draw());
});

// ---------------- Rendering ----------------
function render() {
  const r = state.last;

  for (const key of Object.keys(METRICS)) {
    const { decimals } = METRICS[key];
    const values = state.readings.map((x) => x[key]);
    $(`value-${key}`).textContent = r ? fmt(r[key], decimals) : "—";
    $(`range-${key}`).textContent = values.length
      ? `Low ${fmt(Math.min(...values), decimals)} · High ${fmt(Math.max(...values), decimals)}`
      : "—";
    charts[key].setData(state.readings.map((x) => ({ v: x[key], t: x.t })));
  }
  $("aqi-band").textContent = r ? `AQI · ${aqiBand(r.aqi)}` : "AQI";
  renderScale(r);

  renderTable();
  renderStatus();
  renderForecast();
  renderWhy();
}

// ---------------- AQI scale (hero) ----------------
const SCALE_MAX = 300;   // right-hand end of the scale; higher readings pin to the edge
const SCALE_STARTS = [0, 51, 101, 151, 201];

function renderScale(r) {
  const marker = $("scale-marker");
  const labels = [...$("scale-labels").children];
  if (!r || !Number.isFinite(r.aqi)) {
    marker.hidden = true;
    $("scale-value").textContent = "—";
    $("scale-band").textContent = "AQI";
    labels.forEach((li) => li.classList.remove("is-current"));
    return;
  }
  const pct = Math.max(0, Math.min(1, r.aqi / SCALE_MAX)) * 100;
  marker.hidden = false;
  marker.style.left = `${pct}%`;
  $("scale-value").textContent = fmt(r.aqi, 0);
  $("scale-band").textContent = `AQI · ${aqiBand(r.aqi)}`;
  const idx = SCALE_STARTS.reduce((acc, start, i) => (r.aqi >= start ? i : acc), 0);
  labels.forEach((li, i) => li.classList.toggle("is-current", i === idx));
}

// ---------------- Trend ----------------
function renderForecast() {
  const el = $("aqi-forecast");
  const f = forecast(state.readings.map((x) => ({ t: x.t, v: x.aqi })));
  el.textContent = describeForecast(f, "AQI");
  el.classList.toggle("forecast-warn", Boolean(f.ok && f.reliable && f.crossings.length));
}

// ---------------- Why this prediction ----------------
const FEATURE_LABEL = { temperature: "Temperature", humidity: "Humidity", aqi: "AQI" };
const FEATURE_UNIT = { temperature: " °C", humidity: " %", aqi: "" };
let explainFor = null;

async function renderWhy() {
  const r = state.last;
  const list = $("why-steps");
  if (!r) {
    explainFor = null;
    list.innerHTML = "";
    return;
  }
  const key = `${r.temperature}|${r.humidity}|${r.aqi}|${r.status}`;
  if (key === explainFor) return;
  explainFor = key;

  try {
    const url = `/api/explain?temperature=${r.temperature}&humidity=${r.humidity}&aqi=${r.aqi}`;
    const res = await fetch(url, { cache: "no-store" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (explainFor !== key) return;   // a newer reading arrived meanwhile

    const info = STATUS_INFO[data.status];
    const steps = data.steps.map((s) =>
      `<li><span class="why-feature">${FEATURE_LABEL[s.feature]}</span>
        <span class="why-rule">${s.op === "<=" ? "at most" : "above"} ${s.threshold}${FEATURE_UNIT[s.feature]}</span>
        <span class="why-now">now ${s.value}${FEATURE_UNIT[s.feature]}</span></li>`
    ).join("");
    const mismatch = data.status !== r.status
      ? `<li class="why-warn">The board said ${esc(r.status)} but this server's copy of the model says ${esc(data.status)}. The board may be running a different model version.</li>`
      : "";
    list.innerHTML = `${steps}<li class="why-result"><span class="badge badge-${info.cls}">${ICONS[data.status]}${info.label}</span></li>${mismatch}`;
  } catch {
    explainFor = null;
    list.innerHTML = '<li class="muted small">Rules unavailable. Start the server to see why.</li>';
  }
}

// ---------------- Map and sites ----------------
const hasPosition = (n) => Number.isFinite(n.lat) && Number.isFinite(n.lon);
const nameOf = (n) => n.name || n.node;
const plural = (n, one, many) => (n === 1 ? one : many);

const mapView = createMap({
  el: $("map"),
  svg: $("nodes-map"),
  onSelect: (id) => selectNode(id),
  onPlace: (lat, lon) => saveLocation(lat, lon, "manual"),
});

// The nodes to draw: everything the server knows, or the one node on the USB cable.
function currentNodes() {
  if (state.mode === "server") {
    // If the server stopped answering, nothing it told us is live any more.
    return state.serverError ? state.nodes.map((n) => ({ ...n, online: false })) : state.nodes;
  }
  const r = state.last;
  if (!r) return [];
  const saved = state.savedLoc[r.node];
  const loc = saved || (hasPosition(r) ? { lat: r.lat, lon: r.lon, locSource: "device" } : {});
  return [{ ...r, ...loc, timestamp: r.t, online: Date.now() - r.t < STALE_MS }];
}

function renderNodes() {
  const list = currentNodes();
  const online = list.filter((n) => n.online).length;
  $("nodes-count").textContent = list.length ? `${online} of ${list.length} online` : "";

  const listEl = $("nodes-list");
  listEl.hidden = list.length < 2;
  listEl.innerHTML = list.length < 2 ? "" : list.map((n) => {
    const info = STATUS_INFO[n.status];
    const selected = n.node === state.node;
    return `<button type="button" class="node-card${selected ? " is-selected" : ""}${n.online ? "" : " is-offline"}" data-node="${esc(n.node)}" aria-pressed="${selected}">
      <span class="node-name">${esc(nameOf(n))}</span>
      <span class="node-sub">${n.name ? esc(n.node) + " · " : ""}${n.online ? "online" : "offline"}</span>
      <span class="node-read">AQI ${fmt(n.aqi, 0)} · ${fmt(n.temperature, 0)} °C</span>
      <span class="badge badge-${info.cls}">${ICONS[n.status]}${info.label}</span>
      ${n.modelOutdated ? '<span class="node-flag">Old model</span>' : ""}
    </button>`;
  }).join("");

  mapView.update(list, { selected: state.node, threshold: alertThreshold() });
  renderLocationPanel(list);
}

function renderLocationPanel(list) {
  const n = list.find((x) => x.node === state.node) || null;
  const placed = list.filter(hasPosition).length;

  $("loc-title").textContent = n ? (n.name ? `${n.name} (${n.node})` : n.node) : "No node yet";

  let text;
  if (state.locMessage) text = state.locMessage;
  else if (!n) text = state.mode === "usb" ? "Connect the ESP32 to see it on the map." : "Waiting for a node to report.";
  else if (hasPosition(n)) text = `Position: ${describeLocation(n)}.`;
  else text = "This node has no position yet. The ESP32 has no GPS, so use this computer's location or place it on the map.";
  $("loc-text").textContent = text;

  $("loc-here").disabled = !n;
  const place = $("loc-place");
  place.hidden = !mapView.canPlace;
  place.disabled = !n;
  place.setAttribute("aria-pressed", String(Boolean(mapView.placing)));
  $("loc-clear").hidden = !(n && (n.locSource === "manual" || n.locSource === "browser"));
  $("map-fit").hidden = placed < 2;

  const empty = $("map-empty");
  const note = placed ? "" : mapView.kind === "leaflet"
    ? "No node has a position yet."
    : "The street map could not load (offline or blocked). Sites with a position appear here as a layout.";
  empty.textContent = note;
  empty.hidden = !note;
  empty.classList.toggle("is-static", mapView.kind !== "leaflet");
}

function setLocMessage(text) {
  state.locMessage = text;
  renderLocationPanel(currentNodes());
}

function selectNode(id) {
  if (!id || id === state.node) return;
  state.node = id;
  state.locMessage = "";
  mapView.place(false);
  state.poll.lastTs = null;
  resetReadings();
  loadHistory().then(() => { render(); renderNodes(); });
}

$("nodes-list").addEventListener("click", (e) => {
  const btn = e.target.closest("[data-node]");
  if (btn) selectNode(btn.dataset.node);
});

// ---- Setting where a node is ----

// USB mode has no node list from the server, so ask once for the positions it has saved.
async function loadSavedLocations() {
  try {
    const all = await (await fetch("/api/nodes", { cache: "no-store" })).json();
    state.savedLoc = Object.fromEntries(all.filter(hasPosition).map((n) => [n.node, { lat: n.lat, lon: n.lon, locSource: n.locSource, locAccuracy: n.locAccuracy }]));
  } catch { /* no server: USB still works without it */ }
}

async function afterLocationChange(id) {
  if (state.mode === "server") { try { await refreshNodes(); } catch { /* keep the old list */ } }
  else await loadSavedLocations();
  renderNodes();
  mapView.focus(id);
}

async function saveLocation(lat, lon, source, accuracy) {
  const id = state.node;
  if (!id) return;
  try {
    const res = await fetch(`/api/nodes/${encodeURIComponent(id)}/location`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ lat, lon, source, accuracy }),
    });
    if (res.status === 404) {
      throw new Error(state.mode === "usb"
        ? "The server has not seen this node yet. Tick “Also save to server”, wait for a reading, then try again."
        : "The server does not know this node yet. Wait for its first reading, then try again.");
    }
    if (!res.ok) throw new Error(`The server did not accept the position (HTTP ${res.status}).`);
    state.locMessage = "";
    await afterLocationChange(id);
  } catch (err) {
    setLocMessage(err instanceof TypeError ? "Could not reach the server, so the position was not saved." : err.message);
    renderNodes();
  }
}

async function clearLocation() {
  const id = state.node;
  if (!id) return;
  try {
    const res = await fetch(`/api/nodes/${encodeURIComponent(id)}/location`, { method: "DELETE" });
    if (!res.ok) throw new Error();
    state.locMessage = "";
    await afterLocationChange(id);
  } catch {
    setLocMessage("Could not remove the pin. Is the server running?");
  }
}

function useMyLocation() {
  if (!state.node) return;
  if (!("geolocation" in navigator)) return setLocMessage("This browser cannot share a location. Place the node on the map instead.");
  if (!window.isSecureContext) {
    return setLocMessage("Browsers only share a location on https or localhost. Open the dashboard at http://localhost:3000, or place the node on the map.");
  }
  setLocMessage("Asking the browser for your location…");
  navigator.geolocation.getCurrentPosition(
    (pos) => saveLocation(pos.coords.latitude, pos.coords.longitude, "browser", pos.coords.accuracy),
    (err) => setLocMessage(err.code === 1
      ? "Location permission was denied. Allow it for this site, or place the node on the map."
      : "Could not get your location. Place the node on the map instead."),
    { enableHighAccuracy: false, timeout: 10000, maximumAge: 60000 }
  );
}

function togglePlacing() {
  const on = !mapView.placing;
  mapView.place(on);
  const n = currentNodes().find((x) => x.node === state.node);
  setLocMessage(on && n ? `Click the map to place ${nameOf(n)}. Press Esc to cancel.` : "");
}

$("loc-here").addEventListener("click", useMyLocation);
$("loc-place").addEventListener("click", togglePlacing);
$("loc-clear").addEventListener("click", clearLocation);
$("map-fit").addEventListener("click", () => mapView.fitAll());
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && mapView.placing) { mapView.place(false); setLocMessage(""); }
});

// ---------------- High-AQI alert ----------------
const SETTINGS_KEY = "econet.alert.v1";
const BASE_TITLE = document.title;
const THRESHOLD_MIN = 20, THRESHOLD_MAX = 500;

function loadSettings() {
  try {
    const raw = JSON.parse(localStorage.getItem(SETTINGS_KEY));
    return raw && typeof raw === "object" ? raw : {};
  } catch { return {}; }
}
function saveSettings() {
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(alertCfg)); } catch { /* private mode: settings last for this visit */ }
}

const stored = loadSettings();
const alertCfg = {
  enabled: stored.enabled !== false,
  threshold: Number.isFinite(stored.threshold) ? Math.min(THRESHOLD_MAX, Math.max(THRESHOLD_MIN, stored.threshold)) : 150,
  sound: stored.sound !== false,
  notify: stored.notify === true && "Notification" in window && Notification.permission === "granted",
};
let hasStoredThreshold = Number.isFinite(stored.threshold);
const tracker = createAlertTracker({ threshold: alertCfg.threshold });

const alertThreshold = () => (alertCfg.enabled ? alertCfg.threshold : NaN);

function syncAlertControls() {
  $("alert-enabled").checked = alertCfg.enabled;
  $("alert-threshold").value = alertCfg.threshold;
  $("alert-sound").checked = alertCfg.sound;
  $("alert-notify").checked = alertCfg.notify;
  document.querySelectorAll(".chip[data-aqi]").forEach((chip) => chip.setAttribute("aria-pressed", String(Number(chip.dataset.aqi) === alertCfg.threshold)));
}

// ---- Sound (the browser only allows it after the person has clicked or typed on the page) ----
let audioCtx = null;

function unlockAudio() {
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return;
  if (!audioCtx) audioCtx = new AC();
  if (audioCtx.state === "suspended") audioCtx.resume().catch(() => {});
}
for (const ev of ["pointerdown", "keydown"]) document.addEventListener(ev, unlockAudio, { passive: true });

function beep() {
  const ctx = audioCtx;
  if (!ctx) return;
  const play = () => {
    const t0 = ctx.currentTime;
    [880, 660, 880].forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      const t = t0 + i * 0.28;
      osc.type = "sine";
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.exponentialRampToValueAtTime(0.25, t + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.22);
      osc.connect(gain).connect(ctx.destination);
      osc.start(t);
      osc.stop(t + 0.24);
    });
  };
  if (ctx.state === "running") play();
  else ctx.resume().then(play).catch(() => {});
}

function notifyHigh(n, isTest = false) {
  if (alertCfg.sound) beep();
  if (alertCfg.notify && "Notification" in window && Notification.permission === "granted") {
    try {
      const note = new Notification(isTest ? "EcoNet test alert" : `High AQI at ${nameOf(n)}`, {
        body: `AQI ${Math.round(n.aqi)} (${aqiBand(n.aqi)}). Alert level is ${alertCfg.threshold}.`,
        tag: `econet-${n.node}`,
      });
      note.onclick = () => { window.focus(); note.close(); };
    } catch { /* some mobile browsers only allow notifications from a service worker */ }
  }
}

// ---- Banner and status line ----
function renderAlertBanner(active) {
  const items = state.testAlert ? [state.testAlert, ...active] : active;
  $("alert-banner").hidden = items.length === 0;
  $("alert-bar").classList.toggle("is-firing", items.length > 0);

  if (!items.length) { document.title = BASE_TITLE; return; }

  const top = items[0];
  const more = items.length - 1;
  $("alert-title").textContent = top.test
    ? "Test alert: this is what a high-AQI alert looks like"
    : `High AQI at ${nameOf(top)}: ${Math.round(top.aqi)} (${aqiBand(top.aqi)})`;
  $("alert-detail").textContent =
    `Alert level is AQI ${alertCfg.threshold}.` +
    (more ? ` ${more} more ${plural(more, "site is", "sites are")} also above it.` : "");
  $("alert-show").hidden = Boolean(top.test);
  $("alert-show").textContent = hasPosition(top) ? "Show on map" : "Show node";
  document.title = `⚠ AQI ${Math.round(top.aqi)} · EcoNet`;
}

function renderAlertStatus(list) {
  const live = list.filter((n) => n.online).length;
  const high = tracker.highCount(list);
  let text;
  if (!alertCfg.enabled) text = "Alerts are off in this dashboard.";
  else if (!list.length) text = "Watching for readings.";
  else if (!live) text = "No node is online right now.";
  else if (high) text = `${high} of ${live} online ${plural(live, "site is", "sites are")} at or above AQI ${alertCfg.threshold}.`;
  else text = `Watching ${live} online ${plural(live, "site", "sites")}. ${plural(live, "It has", "None has")} not reached AQI ${alertCfg.threshold}.`;

  if (alertCfg.enabled && alertCfg.sound && !(audioCtx && audioCtx.state === "running")) {
    text += " Click anywhere on the page once so the browser allows sound.";
  }
  if (state.alertMsg) text = `${state.alertMsg} ${text}`;

  const el = $("alert-status");
  el.textContent = text;
  el.classList.toggle("is-firing", alertCfg.enabled && high > 0);
}

// Run after every refresh of the nodes (server feed) or every reading (USB).
function checkAqiAlerts() {
  const list = currentNodes();
  if (!alertCfg.enabled) tracker.reset();
  else {
    tracker.setThreshold(alertCfg.threshold);
    const { raised, remind } = tracker.update(list);
    for (const n of [...raised, ...remind]) notifyHigh(n);
  }
  renderAlertBanner(alertCfg.enabled ? tracker.active(list) : []);
  renderAlertStatus(list);
  updateDialBar();
}

// ---------------- Dial authorities (demo only: nothing is ever called) ----------------
const HUMIDITY_HIGH = 90;      // % relative humidity counted as "too high"
const DIAL_HOLD_MS = 30000;    // the strip stays this long after the last too-high reading, so it can be clicked
const dial = { reason: "", seenAt: 0, timers: [] };

// Online nodes whose AQI is at/above the alert level or whose humidity is at/above HUMIDITY_HIGH. Worst first.
function dialReasons(list) {
  const out = [];
  for (const n of list) {
    if (!n.online) continue;
    if (Number.isFinite(n.aqi) && n.aqi >= alertCfg.threshold) out.push({ text: `AQI ${Math.round(n.aqi)} at ${nameOf(n)}`, score: n.aqi / alertCfg.threshold });
    if (Number.isFinite(n.humidity) && n.humidity >= HUMIDITY_HIGH) out.push({ text: `humidity ${Math.round(n.humidity)}% at ${nameOf(n)}`, score: n.humidity / HUMIDITY_HIGH });
  }
  return out.sort((a, b) => b.score - a.score);
}

function updateDialBar() {
  const reasons = dialReasons(currentNodes());
  const now = Date.now();
  if (reasons.length) {
    const more = reasons.length - 1;
    dial.seenAt = now;
    dial.reason = `Too high: ${reasons[0].text}` + (more ? ` (+${more} more ${plural(more, "reading", "readings")})` : "") + ".";
  }
  const show = dial.seenAt > 0 && now - dial.seenAt < DIAL_HOLD_MS;
  $("dial-bar").hidden = !show;
  if (show) $("dial-reason").textContent = dial.reason;
}

$("dial-btn").addEventListener("click", () => {
  const btn = $("dial-btn");
  const note = $("dial-note");
  btn.disabled = true;
  btn.classList.add("is-dialling");
  btn.textContent = "Dialling…";
  note.textContent = "Simulated call. Nobody is being contacted.";
  dial.timers.forEach(clearTimeout);
  dial.timers = [
    setTimeout(() => {
      btn.classList.remove("is-dialling");
      btn.textContent = "Connected (simulated)";
      note.textContent = "Demo only: no call was placed and no one was alerted.";
    }, 2500),
    setTimeout(() => {
      btn.disabled = false;
      btn.textContent = "Dial authorities";
      note.textContent = "Demo only: this button does not call anyone.";
    }, 7000)
  ];
});

setInterval(updateDialBar, 1000);   // lets the strip expire even when no new reading arrives

function setThreshold(value) {
  const v = Math.round(Number(value));
  if (!Number.isFinite(v)) { syncAlertControls(); return; }
  alertCfg.threshold = Math.min(THRESHOLD_MAX, Math.max(THRESHOLD_MIN, v));
  hasStoredThreshold = true;
  saveSettings();
  syncAlertControls();
  tracker.reset();   // a changed level is judged fresh: raising it clears the banner, lowering it can raise one
  checkAqiAlerts();
  renderNodes();
}

$("alert-enabled").addEventListener("change", (e) => {
  alertCfg.enabled = e.target.checked;
  saveSettings();
  checkAqiAlerts();
  renderNodes();
});
$("alert-threshold").addEventListener("change", (e) => setThreshold(e.target.value));
document.querySelectorAll(".chip[data-aqi]").forEach((chip) => chip.addEventListener("click", () => setThreshold(chip.dataset.aqi)));
$("alert-sound").addEventListener("change", (e) => { alertCfg.sound = e.target.checked; saveSettings(); checkAqiAlerts(); });

$("alert-notify").addEventListener("change", async (e) => {
  state.alertMsg = "";
  if (!e.target.checked) {
    alertCfg.notify = false;
  } else if (!("Notification" in window) || !window.isSecureContext) {
    state.alertMsg = "Desktop notifications need https or localhost.";
    alertCfg.notify = false;
  } else {
    const result = Notification.permission === "default" ? await Notification.requestPermission() : Notification.permission;
    alertCfg.notify = result === "granted";
    if (!alertCfg.notify) state.alertMsg = "The browser blocked notifications. Allow them in this site's settings.";
  }
  saveSettings();
  syncAlertControls();
  checkAqiAlerts();
});

$("alert-test").addEventListener("click", () => {
  unlockAudio();
  state.testAlert = { test: true, node: "__test", name: "Test", aqi: alertCfg.threshold + 25, online: true };
  notifyHigh(state.testAlert, true);
  checkAqiAlerts();
  clearTimeout(state.testTimer);
  state.testTimer = setTimeout(() => { state.testAlert = null; checkAqiAlerts(); }, 8000);
});

$("alert-dismiss").addEventListener("click", () => {
  tracker.dismiss(tracker.active(currentNodes()).map((n) => n.node));
  state.testAlert = null;
  checkAqiAlerts();
});

$("alert-show").addEventListener("click", () => {
  const top = tracker.active(currentNodes())[0];
  if (!top) return;
  selectNode(top.node);
  $("map-card").scrollIntoView({ behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" });
  mapView.focus(top.node);
});

syncAlertControls();

function renderStatus() {
  const r = state.last;
  const card = $("status-card");
  const stale = !r || Date.now() - r.t > STALE_MS;

  card.className = "card status-card";
  if (!r) {
    card.classList.add("status-none");
    $("status-icon").innerHTML = ICONS.NONE;
    $("status-label").textContent = "No data yet";
    $("status-desc").textContent = state.mode === "usb"
      ? "Plug in the ESP32 and press Connect ESP32."
      : "Waiting for the ESP32 to post to the server.";
  } else {
    const info = STATUS_INFO[r.status];
    if (stale) {
      card.classList.add("status-stale");
      $("status-label").textContent = `${info.label} (last known)`;
      $("status-desc").textContent = "No new readings recently. Check the cable, power or Wi-Fi.";
    } else {
      card.classList.add(`status-${info.cls}`);
      $("status-label").textContent = info.label;
      $("status-desc").textContent = info.desc;
    }
    $("status-icon").innerHTML = ICONS[r.status];
  }

  $("meta-node").textContent = r ? (r.name ? `${r.name} (${r.node})` : r.node) : "—";
  const model = (r && r.model) || state.modelVersion;
  const outdated = Boolean(r && r.model && state.modelVersion && r.model !== state.modelVersion);
  $("meta-model").textContent = !model ? "—" : outdated ? `v${model} · latest is v${state.modelVersion}, reflash the board` : `v${model}`;
  $("meta-source").textContent = !r ? "—" : r.source === "usb" ? "USB serial" : r.source === "serial" ? "USB (via server)" : "Wi-Fi";
  $("meta-sensors").textContent = !r ? "—" : r.sensors === "real" ? "Real (DHT22 + MQ-135)" : "Simulated";
  $("meta-updated").textContent = r ? relativeTime(r.t) : "—";

  renderPill(stale);
}

function relativeTime(ts) {
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 2) return "just now";
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m ago` : timeOf(ts);
}

function renderPill(stale) {
  const pill = $("conn-pill");
  let cls = "pill-idle", text = "Disconnected";

  if (state.mode === "usb") {
    if (state.usb.port) {
      if (!stale) { cls = "pill-live"; text = "Live · USB"; }
      else { cls = "pill-wait"; text = "Connected · waiting"; }
    }
  } else if (state.serverError) {
    cls = "pill-error"; text = "Server unreachable";
  } else if (state.last && !stale) {
    cls = "pill-live"; text = "Live · Server";
  } else {
    cls = "pill-wait"; text = "Waiting for ESP32";
  }

  pill.className = `pill ${cls}`;
  $("conn-text").textContent = text;
}

function renderTable() {
  const body = $("readings-body");
  const rows = state.readings.slice(-8).reverse();
  $("reading-count").textContent = `${state.readings.length} reading${state.readings.length === 1 ? "" : "s"}`;

  if (!rows.length) {
    body.innerHTML = '<tr class="empty-row"><td colspan="5">Waiting for readings…</td></tr>';
    return;
  }

  body.innerHTML = rows.map((r) => {
    const info = STATUS_INFO[r.status];
    return `<tr>
      <td>${timeOf(r.t)}</td>
      <td class="num">${fmt(r.temperature, 1)} °C</td>
      <td class="num">${fmt(r.humidity, 0)} %</td>
      <td class="num">${fmt(r.aqi, 0)}</td>
      <td><span class="badge badge-${info.cls}">${ICONS[r.status]}${info.label}</span></td>
    </tr>`;
  }).join("");
}

// ---------------- Ingest ----------------
const realOnly = () => $("real-only").checked;
let hiddenSimulated = 0;

function ingest(reading, source, timestamp = Date.now()) {
  if (reading.sensors !== "real" && realOnly()) {
    hiddenSimulated++;
    showNotice("Receiving simulated readings, which are hidden. Flash the firmware with USE_REAL_SENSORS 1, or untick “Real sensors only”.");
    return;
  }
  if (hiddenSimulated) { hiddenSimulated = 0; showNotice(""); }
  const entry = { ...reading, source, t: timestamp };
  state.readings.push(entry);
  if (state.readings.length > MAX_POINTS) state.readings.shift();
  state.last = entry;
  render();

  if (state.mode === "usb") {
    if (state.node !== entry.node) {
      state.node = entry.node;
      loadSavedLocations().then(renderNodes);
    }
    renderNodes();
    checkAqiAlerts();
  }
}

function resetReadings() {
  state.readings = [];
  state.last = null;
  render();
}

// ---------------- USB (Web Serial) ----------------
const hasSerial = "serial" in navigator;

async function connectUsb() {
  if (state.usb.port) return disconnectUsb();

  try {
    const port = await navigator.serial.requestPort();
    await port.open({ baudRate: BAUD_RATE });
    state.usb.port = port;
    showNotice("");
    logLine(`Serial port opened at ${BAUD_RATE} baud`);
    updateControls();
    renderStatus();
    readLoop(port);
  } catch (err) {
    if (err.name !== "NotFoundError") {
      showNotice(`Could not open the port: ${err.message}. Close the Arduino Serial Monitor and try again.`);
    }
  }
}

async function readLoop(port) {
  const parser = createLineParser(
    (reading) => {
      ingest(reading, "usb");
      forwardToServer(reading);
    },
    logLine
  );
  const decoder = new TextDecoder();
  state.usb.keepReading = true;

  while (port.readable && state.usb.keepReading) {
    const reader = port.readable.getReader();
    state.usb.reader = reader;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        parser.push(decoder.decode(value, { stream: true }));
      }
    } catch (err) {
      logLine(`Serial error: ${err.message}`);
    } finally {
      reader.releaseLock();
    }
  }

  try { await port.close(); } catch { /* already closed */ }
  if (state.usb.port === port) state.usb.port = null;
  state.usb.reader = null;
  logLine("Serial port closed");
  updateControls();
  renderStatus();
}

async function disconnectUsb() {
  state.usb.keepReading = false;
  try { await state.usb.reader?.cancel(); } catch { /* ignore */ }
}

function forwardToServer(reading) {
  if (!$("forward").checked) return;
  fetch("/data", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...reading, source: "serial" }),
  }).catch(() => { /* dashboard still works without the server */ });
}

if (hasSerial) {
  navigator.serial.addEventListener("disconnect", (e) => {
    if (e.target === state.usb.port) {
      showNotice("ESP32 was unplugged.");
      disconnectUsb();
    }
  });
}

// ---------------- Server feed ----------------
// Reads /api/nodes, keeps the Sites panel current and picks the node to show.
// Returns true when the shown node changed (its history then has to be reloaded).
async function refreshNodes() {
  const all = await (await fetch("/api/nodes", { cache: "no-store" })).json();
  state.nodes = all.filter((n) => n.sensors === "real" || !realOnly());

  const allHidden = all.length > 0 && state.nodes.length === 0;
  if (allHidden) { showNotice(SIM_NOTICE); state.simNotice = true; }
  else if (state.simNotice) { showNotice(""); state.simNotice = false; }

  let changed = false;
  if (!state.nodes.some((n) => n.node === state.node)) {
    const next = state.nodes.length ? state.nodes[0].node : null;
    changed = next !== state.node;
    state.node = next;
  }
  return changed;
}

async function loadHistory() {
  try {
    const q = state.node ? `&node=${encodeURIComponent(state.node)}` : "";
    const history = await (await fetch(`/api/history?limit=${MAX_POINTS}${q}`)).json();
    state.readings = history
      .filter((r) => r.sensors === "real" || !realOnly())
      .map((r) => ({ ...r, t: r.timestamp }));
    state.last = state.readings[state.readings.length - 1] || null;
    state.poll.lastTs = state.last ? state.last.t : null;
    state.serverError = false;
  } catch {
    state.serverError = true;
  }
}

async function startPolling() {
  stopPolling();
  try { await refreshNodes(); } catch { state.serverError = true; }
  await loadHistory();
  render();
  renderNodes();
  checkAqiAlerts();
  pollOnce();
  state.poll.timer = setInterval(pollOnce, POLL_MS);
}

function stopPolling() {
  clearInterval(state.poll.timer);
  state.poll.timer = null;
}

async function pollOnce() {
  try {
    if (await refreshNodes()) { state.poll.lastTs = null; resetReadings(); await loadHistory(); render(); }
    state.serverError = false;

    const entry = state.nodes.find((n) => n.node === state.node);
    renderNodes();
    checkAqiAlerts();
    if (entry && entry.timestamp !== state.poll.lastTs && STATUS_INFO[entry.status]) {
      state.poll.lastTs = entry.timestamp;
      ingest(entry, entry.source || "wifi", entry.timestamp);
      return;
    }
  } catch {
    state.serverError = true;
  }
  renderStatus();
}

// ---------------- Mode switching ----------------
function updateControls() {
  const usb = state.mode === "usb";
  const btn = $("connect-btn");
  btn.hidden = !usb;
  $("forward-wrap").hidden = !usb;
  btn.disabled = !hasSerial;
  btn.textContent = state.usb.port ? "Disconnect" : "Connect ESP32";
  btn.className = state.usb.port ? "btn btn-secondary" : "btn btn-primary";
}

async function setMode(mode) {
  state.mode = mode;
  state.node = null;
  state.locMessage = "";
  mapView.place(false);
  tracker.reset();
  resetReadings();

  if (mode === "usb") {
    stopPolling();
    state.serverError = false;
    loadSavedLocations();
    renderNodes();
    checkAqiAlerts();
    showNotice(hasSerial ? "" : "USB mode needs Chrome or Edge (Web Serial). Use Server feed in this browser.");
  } else {
    await disconnectUsb();
    showNotice("");
    startPolling();
  }
  updateControls();
  renderStatus();
}

document.querySelectorAll('input[name="source"]').forEach((input) => {
  input.addEventListener("change", () => setMode(input.value));
});
$("connect-btn").addEventListener("click", connectUsb);
$("real-only").addEventListener("change", () => {
  hiddenSimulated = 0;
  showNotice("");
  resetReadings();
  if (state.mode === "server") startPolling();
});

// ---------------- Start ----------------
fetch("/api/info")
  .then((r) => r.json())
  .then((info) => {
    state.modelVersion = info.modelVersion;
    // Same default level as the server's own alert, unless this browser already chose one.
    if (!hasStoredThreshold && Number.isFinite(info.aqiAlert) && info.aqiAlert > 0) {
      alertCfg.threshold = Math.min(THRESHOLD_MAX, Math.max(THRESHOLD_MIN, info.aqiAlert));
      syncAlertControls();
      checkAqiAlerts();
    }
    if (!info.hasDecisionTree) $("tree-link").hidden = true;
    renderStatus();
  })
  .catch(() => {});

setInterval(renderStatus, 1000); // keeps "Last update" and the live pill honest
setInterval(() => {              // a USB cable that goes quiet must stop counting as online
  if (state.mode === "usb") { renderNodes(); checkAqiAlerts(); }
}, 2000);
setMode("server");
