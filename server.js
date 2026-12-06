const express = require("express");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { createModel, findModelFile } = require("./lib/model");

const app = express();
const PORT = Number(process.env.PORT) || 3000;

const STATUSES = ["SAFE", "MODERATE", "ALERT"];
const STALE_MS = 10000;     // no reading for 10 s => node counts as offline
const HISTORY_MAX = 1000;   // readings kept in memory, all nodes together
const BATCH_MAX = 100;      // readings accepted in one /data/batch call
const BATCH_MAX_AGE_MS = 24 * 60 * 60 * 1000;

const MODEL_H = process.env.MODEL_H || findModelFile(__dirname);
const model = createModel(MODEL_H);

// Saved readings survive restarts. One CSV line per reading.
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const LOG_FILE = path.join(DATA_DIR, "readings.csv");
const LOG_HEADER = "timestamp,node,temperature,humidity,aqi,status,sensors\n";

// Alerts (optional): set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID to enable.
const TELEGRAM_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const TELEGRAM_CHAT = process.env.TELEGRAM_CHAT_ID;
const ALERT_COOLDOWN_MS = Number(process.env.ALERT_COOLDOWN_MS) || 5 * 60 * 1000;
const TREE_PNG = path.join(__dirname, "EcoNetAI", "decision_tree.png");

// High-AQI alert: a real reading at or above this value also triggers the alert (0 turns it off).
// The dashboard uses the same number as its default alert level.
const AQI_ALERT = process.env.AQI_ALERT === undefined || process.env.AQI_ALERT === "" ? 150 : Math.max(0, Number(process.env.AQI_ALERT) || 0);

// Where nodes are placed on the map. Set from the dashboard (pin or browser location).
const LOCATIONS_FILE = path.join(DATA_DIR, "locations.json");

// Access control (optional).
//   DEVICE_KEY                       boards must send it as the x-api-key header
//   DASHBOARD_USER + DASHBOARD_PASS  browsers must log in (HTTP basic auth)
const DEVICE_KEY = process.env.DEVICE_KEY;
const DASH_USER = process.env.DASHBOARD_USER;
const DASH_PASS = process.env.DASHBOARD_PASS;
const DASH_AUTH = Boolean(DASH_USER && DASH_PASS);

app.use(express.json({ limit: "64kb" }));

// ------------------------
// Access control
// ------------------------

function safeEqual(a, b) {
    const x = Buffer.from(String(a));
    const y = Buffer.from(String(b));
    return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function basicOk(req) {
    const header = req.headers.authorization || "";
    if (!header.startsWith("Basic ")) return false;
    const [user, ...rest] = Buffer.from(header.slice(6), "base64").toString().split(":");
    return safeEqual(user, DASH_USER) && safeEqual(rest.join(":"), DASH_PASS);
}

function deny(res) {
    res.set("WWW-Authenticate", 'Basic realm="EcoNet"');
    res.status(401).json({ success: false, error: "Authentication required" });
}

// Everything the browser reads needs the dashboard login (when one is set).
app.use((req, res, next) => {
    if (req.method === "POST" || !DASH_AUTH || basicOk(req)) return next();
    deny(res);
});

// Posting readings: a valid device key, or the dashboard login (USB forwarding from the browser).
function ingestAuth(req, res, next) {
    if (!DEVICE_KEY && !DASH_AUTH) return next();
    const key = req.headers["x-api-key"];
    if (DEVICE_KEY && key && safeEqual(key, DEVICE_KEY)) return next();
    if (DASH_AUTH && basicOk(req)) return next();
    deny(res);
}

app.use(express.static(path.join(__dirname, "public")));

// ------------------------
// Readings
// ------------------------

let latestData = null;
const history = [];                 // oldest first, all nodes
const nodes = {};                   // node id -> { node, name, lat, lon, last }
const lastAlerting = {};            // node -> was it alerting on the previous reading
const lastAlertAt = {};             // node -> time of last alert message

function rememberNode(r) {
    const entry = nodes[r.node] || (nodes[r.node] = { node: r.node });
    if (r.name) entry.name = r.name;
    if (Number.isFinite(r.lat) && Number.isFinite(r.lon)) { entry.lat = r.lat; entry.lon = r.lon; }
    if (!entry.last || r.timestamp >= entry.last.timestamp) entry.last = r;
}

function addToHistory(readings) {
    history.push(...readings);
    history.sort((a, b) => a.timestamp - b.timestamp);
    if (history.length > HISTORY_MAX) history.splice(0, history.length - HISTORY_MAX);
    for (const r of readings) rememberNode(r);
    const newest = readings.reduce((a, b) => (a.timestamp >= b.timestamp ? a : b));
    if (!latestData || newest.timestamp >= latestData.timestamp) latestData = newest;
}

// ---- Saved history ----

function loadHistory() {
    try {
        const lines = fs.readFileSync(LOG_FILE, "utf8").trim().split("\n").slice(1);
        const loaded = [];
        for (const line of lines.slice(-HISTORY_MAX)) {
            const [timestamp, node, temperature, humidity, aqi, status, sensors] = line.split(",");
            if (!STATUSES.includes(status)) continue;
            loaded.push({
                node, temperature: Number(temperature), humidity: Number(humidity),
                aqi: Number(aqi), status, sensors: sensors === "real" ? "real" : "simulated",
                source: "saved", timestamp: Number(timestamp)
            });
        }
        if (loaded.length) addToHistory(loaded);
    } catch {
        // no saved file yet
    }
}

function saveReadings(list) {
    try
     {
        fs.mkdirSync(DATA_DIR, { recursive: true });
        if (!fs.existsSync(LOG_FILE)) fs.writeFileSync(LOG_FILE, LOG_HEADER);
        const lines = list.map((r) =>
            `${r.timestamp},${r.node.replace(/[,\n]/g, " ")},${r.temperature},${r.humidity},${r.aqi},${r.status},${r.sensors}\n`
        );
        fs.appendFileSync(LOG_FILE, lines.join(""));
    } catch (err) {
        console.error("Could not save reading:", err.message);
    }
}

// ---- Node locations ----
// A node's position comes from its firmware (NODE_LAT / NODE_LON), or from a pin set in the
// dashboard, which wins. The ESP32 has no GPS, so every position here is a stated one.

const locations = {};               // node -> { lat, lon, source: "manual" | "browser", accuracy?, savedAt }

const validLatLon = (lat, lon) => Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180;
const toNumber = (v) => (v === undefined || v === null || v === "" || typeof v === "boolean" ? NaN : Number(v));

function loadLocations() {
    try {
        const saved = JSON.parse(fs.readFileSync(LOCATIONS_FILE, "utf8"));
        for (const [id, l] of Object.entries(saved)) {
            if (l && validLatLon(l.lat, l.lon)) locations[id] = l;
        }
    } catch {
        // no saved locations yet
    }
}

function saveLocations() {
    try {
        fs.mkdirSync(DATA_DIR, { recursive: true });
        fs.writeFileSync(LOCATIONS_FILE, JSON.stringify(locations, null, 2));
    } catch (err) {
        console.error("Could not save locations:", err.message);
    }
}

// Where a node is shown: { lat, lon, locSource, locAccuracy? } or {} when it has no position.
function locationOf(id) {
    const pinned = locations[id];
    if (pinned) return { lat: pinned.lat, lon: pinned.lon, locSource: pinned.source, locAccuracy: pinned.accuracy };
    const n = nodes[id];
    if (n && Number.isFinite(n.lat) && Number.isFinite(n.lon)) return { lat: n.lat, lon: n.lon, locSource: "device" };
    return {};
}

loadLocations();

// ---- Alerts ----

const aqiHigh = (r) => AQI_ALERT > 0 && r.aqi >= AQI_ALERT;
const isAlerting = (r) => r.status === "ALERT" || aqiHigh(r);

async function sendAlert(r) {
    // Only quote the tree's rules when the model itself said ALERT; a high AQI on its own has a simpler reason.
    let why = "";
    if (r.status === "ALERT") {
        try { why = model.explain(r.temperature, r.humidity, r.aqi).text; } catch { /* model unreadable */ }
    }
    const highAqi = aqiHigh(r) ? `High AQI: ${r.aqi} (alert level ${AQI_ALERT})` : "";

    const loc = locationOf(r.node);
    const where = validLatLon(loc.lat, loc.lon)
        ? `https://www.openstreetmap.org/?mlat=${loc.lat}&mlon=${loc.lon}#map=16/${loc.lat}/${loc.lon}`
        : "";

    const text =
        `EcoNet ALERT - ${r.name || r.node}\n` +
        `AQI ${r.aqi}, ${r.temperature}\u00B0C, ${r.humidity}% humidity\n` +
        `Status: ${r.status}` +
        (highAqi ? `\n${highAqi}` : "") +
        (why ? `\nWhy: ${why}` : "") +
        (where ? `\nMap: ${where}` : "");

    console.log("ALERT:", text.replace(/\n/g, " | "));
    if (!TELEGRAM_TOKEN || !TELEGRAM_CHAT) return;

    try {
        const res = await fetch(`https://api.telegram.org/bot${TELEGRAM_TOKEN}/sendMessage`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ chat_id: TELEGRAM_CHAT, text })
        });
        if (!res.ok) console.error("Telegram error:", res.status);
    } catch (err) {
        console.error("Telegram failed:", err.message);
    }
}

// Alert when a node newly starts alerting (model says ALERT, or AQI reaches the limit),
// at most once per cooldown per node.
function checkAlert(r) {
    const was = lastAlerting[r.node];
    const now = isAlerting(r);
    lastAlerting[r.node] = now;

    if (r.sensors !== "real") return;   // never alert authorities on simulated data
    if (!now || was) return;
    if (Date.now() - (lastAlertAt[r.node] || 0) < ALERT_COOLDOWN_MS) return;

    lastAlertAt[r.node] = Date.now();
    sendAlert(r);
}

loadHistory();

// Accepts the JSON the ESP32 sends; returns a clean reading or null.
function normalizeReading(body, fallbackSource, timestamp = Date.now()) {
    if (!body || typeof body !== "object") return null;

    const temperature = Number(body.temperature);
    const humidity = Number(body.humidity);
    const aqi = Number(body.aqi);
    const status = String(body.status || "").toUpperCase();

    if (![temperature, humidity, aqi].every(Number.isFinite)) return null;
    if (!STATUSES.includes(status)) return null;

    const lat = body.lat === undefined || body.lat === null || body.lat === "" ? NaN : Number(body.lat);
    const lon = body.lon === undefined || body.lon === null || body.lon === "" ? NaN : Number(body.lon);
    const hasLocation = Math.abs(lat) <= 90 && Math.abs(lon) <= 180;

    return {
        node: String(body.node || "Node001").slice(0, 32),
        name: body.name ? String(body.name).slice(0, 40) : undefined,
        temperature,
        humidity,
        aqi,
        status,
        model: body.model ? String(body.model).slice(0, 16) : undefined,
        sensors: body.sensors === "real" ? "real" : "simulated",   // anything not marked real is treated as simulated
        source: body.source === "serial" ? "serial" : fallbackSource,
        lat: hasLocation ? lat : undefined,
        lon: hasLocation ? lon : undefined,
        timestamp
    };
}

function logReading(r, suffix = "") {
    const time = new Date(r.timestamp).toLocaleTimeString();
    console.log(
        `${time}  ${r.node}  ${r.temperature}°C  ${r.humidity}%  ` +
        `AQI ${r.aqi}  ${r.status}  (${r.source}, ${r.sensors} sensors)${suffix}`
    );
}

// ------------------------
// Receive data from ESP32 (Wi-Fi) or from the dashboard (USB forward)
// ------------------------

app.post("/data", ingestAuth, (req, res) => {
    const reading = normalizeReading(req.body, "wifi");

    if (!reading) {
        return res.status(400).json({
            success: false,
            error: "Expected { temperature, humidity, aqi, status: SAFE|MODERATE|ALERT }"
        });
    }

    addToHistory([reading]);
    saveReadings([reading]);
    checkAlert(reading);
    logReading(reading);

    res.json({ success: true });
});

// Readings the board kept while Wi-Fi was down. Shared fields (node, model, sensors, lat, lon)
// sit at the top; each item has its own values and "ageMs" (how long ago it was taken).
app.post("/data/batch", ingestAuth, (req, res) => {
    const body = req.body;
    if (!body || !Array.isArray(body.readings) || body.readings.length === 0) {
        return res.status(400).json({ success: false, error: "Expected { node?, readings: [{ temperature, humidity, aqi, status, ageMs }] }" });
    }

    const now = Date.now();
    const accepted = [];
    let rejected = 0;

    for (const item of body.readings.slice(0, BATCH_MAX)) {
        const age = Math.min(Math.max(Number(item && item.ageMs) || 0, 0), BATCH_MAX_AGE_MS);
        const reading = normalizeReading({ ...body, ...item, readings: undefined }, "wifi", now - age);
        if (reading) { reading.buffered = true; accepted.push(reading); } else rejected++;
    }
    rejected += Math.max(0, body.readings.length - BATCH_MAX);

    if (!accepted.length) {
        return res.status(400).json({ success: false, error: "No valid readings in batch", rejected });
    }

    accepted.sort((a, b) => a.timestamp - b.timestamp);
    addToHistory(accepted);
    saveReadings(accepted);
    for (const r of accepted) {
        // Replay status changes in order, but only alert for readings that are still recent.
        if (now - r.timestamp < 2 * 60 * 1000) checkAlert(r); else lastAlerting[r.node] = isAlerting(r);
    }
    console.log(`Synced ${accepted.length} buffered reading(s) from ${accepted[0].node}` + (rejected ? ` (${rejected} rejected)` : ""));

    res.json({ success: true, accepted: accepted.length, rejected });
});

// ------------------------
// Dashboard reads these
// ------------------------

app.get("/data", (req, res) => {
    if (!latestData) {
        return res.json({
            node: "Node001",
            temperature: 0,
            humidity: 0,
            aqi: 0,
            status: "OFFLINE",
            timestamp: null,
            online: false
        });
    }

    res.json({
        ...latestData,
        online: Date.now() - latestData.timestamp < STALE_MS
    });
});

app.get("/api/history", (req, res) => {
    const limit = Math.min(Number(req.query.limit) || 300, HISTORY_MAX);
    const node = req.query.node ? String(req.query.node) : null;
    const list = node ? history.filter((r) => r.node === node) : history;
    res.json(list.slice(-limit));
});

// One entry per node: its latest reading, whether it is online, and optional map position.
app.get("/api/nodes", (req, res) => {
    let serverVersion = null;
    try { serverVersion = model.version; } catch { /* model unreadable */ }

    const list = Object.values(nodes).map((n) => {
        const loc = locationOf(n.node);
        return {
            ...n.last,
            node: n.node,
            name: n.name,
            lat: loc.lat,
            lon: loc.lon,
            locSource: loc.locSource,       // "device" | "manual" | "browser" (undefined = no position)
            locAccuracy: loc.locAccuracy,   // metres, only for "browser"
            online: Date.now() - n.last.timestamp < STALE_MS,
            modelOutdated: Boolean(n.last.model && serverVersion && n.last.model !== serverVersion)
        };
    });
    list.sort((a, b) => a.node.localeCompare(b.node));
    res.json(list);
});

// Pin a node on the map: { lat, lon, source?: "manual" | "browser", accuracy?: metres }.
// Needs the dashboard login when one is set (same as every other non-POST route).
app.put("/api/nodes/:node/location", (req, res) => {
    const id = req.params.node;
    if (!nodes[id]) return res.status(404).json({ success: false, error: "Unknown node. It has to report once before it can be placed." });

    const body = req.body || {};
    const lat = toNumber(body.lat);
    const lon = toNumber(body.lon);
    if (!validLatLon(lat, lon)) {
        return res.status(400).json({ success: false, error: "Expected { lat: -90..90, lon: -180..180 }" });
    }

    const accuracy = toNumber(body.accuracy);
    locations[id] = {
        lat: Math.round(lat * 1e5) / 1e5,
        lon: Math.round(lon * 1e5) / 1e5,
        source: body.source === "browser" ? "browser" : "manual",
        ...(Number.isFinite(accuracy) && accuracy > 0 ? { accuracy: Math.min(Math.round(accuracy), 100000) } : {}),
        savedAt: Date.now()
    };
    saveLocations();
    res.json({ success: true, node: id, ...locationOf(id) });
});

// Remove the pin; the node falls back to the position in its firmware, if it has one.
app.delete("/api/nodes/:node/location", (req, res) => {
    delete locations[req.params.node];
    saveLocations();
    res.json({ success: true, node: req.params.node, ...locationOf(req.params.node) });
});

// Which rules of the decision tree fired for these values.
app.get("/api/explain", (req, res) => {
    const { temperature, humidity, aqi } = req.query;
    const values = [temperature, humidity, aqi].map((v) => (v === undefined || v === "" ? NaN : Number(v)));
    if (!values.every(Number.isFinite)) {
        return res.status(400).json({ error: "Expected ?temperature=&humidity=&aqi=" });
    }
    try {
        res.json({ ...model.explain(...values), modelVersion: model.version });
    } catch (err) {
        res.status(500).json({ error: `Could not read model.h: ${err.message}` });
    }
});

app.get("/api/info", (req, res) => {
    let modelVersion = null;
    let leaves = null;
    let depth = null;
    try { modelVersion = model.version; leaves = model.leaves; depth = model.depth; } catch { /* model unreadable */ }

    res.json({
        modelVersion,
        modelLeaves: leaves,
        modelDepth: depth,
        staleMs: STALE_MS,
        aqiAlert: AQI_ALERT,
        hasDecisionTree: fs.existsSync(TREE_PNG),
        protected: DASH_AUTH
    });
});

app.get("/api/export.csv", (req, res) => {
    res.download(LOG_FILE, "econet-readings.csv", (err) => {
        if (err && !res.headersSent) res.status(404).json({ error: "No saved readings yet" });
    });
});

app.get("/model/decision_tree.png", (req, res) => {
    res.sendFile(TREE_PNG, (err) => {
        if (err) res.status(404).end();
    });
});

// ------------------------

function lanAddresses() {
    return Object.values(os.networkInterfaces())
        .flat()
        .filter((i) => i && i.family === "IPv4" && !i.internal)
        .map((i) => i.address);
}

if (require.main === module) {
    app.listen(PORT, "0.0.0.0", () => {
        console.log("");
        console.log("EcoNet Server Running");
        console.log(`  AQI alert:   ${AQI_ALERT > 0 ? `AQI ${AQI_ALERT} or higher (set AQI_ALERT to change, 0 = off)` : "off"}`);
        console.log(`  Alerts:      ${TELEGRAM_TOKEN && TELEGRAM_CHAT ? "Telegram on" : "console only (set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID)"}`);
        console.log(`  Access:      ${DASH_AUTH ? "dashboard login on" : "open (set DASHBOARD_USER and DASHBOARD_PASS)"}, ${DEVICE_KEY ? "device key required" : "no device key (set DEVICE_KEY)"}`);
        console.log(`  Dashboard:   http://localhost:${PORT}`);
        for (const ip of lanAddresses()) {
            console.log(`  ESP32 Wi-Fi: http://${ip}:${PORT}/data`);
        }
        console.log("");
    });
}

module.exports = app;
