const test = require("node:test");
const assert = require("node:assert");
const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const root = path.join(__dirname, "..");

function startServer(env = {}) {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "econet-test-"));
  const child = spawn(process.execPath, ["server.js"], {
    cwd: root,
    env: { ...process.env, PORT: String(port), DATA_DIR: dataDir, TELEGRAM_BOT_TOKEN: "", TELEGRAM_CHAT_ID: "", ...env },
  });
  let output = "";
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("server did not start:\n" + output)), 8000);
    const poll = setInterval(() => {
      if (output.includes("EcoNet Server Running")) {
        clearTimeout(timer); clearInterval(poll);
        resolve({
          url: `http://127.0.0.1:${port}`,
          dataDir,
          logs: () => output,
          stop: () => child.kill(),
        });
      }
    }, 50);
  });
}

const post = (url, body, headers = {}) =>
  fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });

const reading = (over = {}) => ({
  node: "Node001", temperature: 31, humidity: 62, aqi: 48, status: "SAFE", model: "1.1", sensors: "real", ...over,
});

test("readings, nodes, history, explain and export", async () => {
  const s = await startServer();
  try {
    assert.strictEqual((await post(s.url + "/data", reading())).status, 200);
    assert.strictEqual((await post(s.url + "/data", { temperature: "x" })).status, 400);
    assert.strictEqual((await post(s.url + "/data", reading({ status: "WEIRD" }))).status, 400);

    await post(s.url + "/data", reading({ node: "Node002", name: "Main gate", lat: 12.97, lon: 77.59, aqi: 180, status: "ALERT", temperature: 40, humidity: 30 }));
    await post(s.url + "/data", reading({ node: "Node003", lat: 999, lon: 77, model: "0.9" }));   // bad latitude is dropped

    const nodes = await (await fetch(s.url + "/api/nodes")).json();
    assert.deepStrictEqual(nodes.map((n) => n.node), ["Node001", "Node002", "Node003"]);
    const n2 = nodes.find((n) => n.node === "Node002");
    assert.strictEqual(n2.name, "Main gate");
    assert.strictEqual(n2.lat, 12.97);
    assert.strictEqual(n2.online, true);
    assert.strictEqual(nodes.find((n) => n.node === "Node003").lat, undefined);
    assert.strictEqual(nodes.find((n) => n.node === "Node003").modelOutdated, true);   // reports model 0.9, server has newer
    assert.strictEqual(nodes.find((n) => n.node === "Node001").modelOutdated, false);

    const hist = await (await fetch(s.url + "/api/history?node=Node002")).json();
    assert.strictEqual(hist.length, 1);
    assert.strictEqual(hist[0].node, "Node002");

    const ex = await (await fetch(s.url + "/api/explain?temperature=40&humidity=30&aqi=180")).json();
    assert.strictEqual(ex.status, "ALERT");
    assert.ok(ex.steps.length >= 1 && ex.text.includes("aqi"));
    assert.strictEqual((await fetch(s.url + "/api/explain?temperature=40")).status, 400);

    const csv = await (await fetch(s.url + "/api/export.csv")).text();
    assert.ok(csv.startsWith("timestamp,node,"));
    assert.strictEqual(csv.trim().split("\n").length, 1 + 3);

    const info = await (await fetch(s.url + "/api/info")).json();
    assert.ok(info.modelVersion && info.modelLeaves > 0);
  } finally { s.stop(); }
});

test("batch upload keeps the board's own timing and order", async () => {
  const s = await startServer();
  try {
    const res = await post(s.url + "/data/batch", {
      node: "Node001", model: "1.1", sensors: "real",
      readings: [
        { temperature: 30, humidity: 60, aqi: 40, status: "SAFE", ageMs: 60000 },
        { temperature: 31, humidity: 60, aqi: 50, status: "SAFE", ageMs: 120000 },
        { temperature: 32, humidity: 60, aqi: 60, status: "SAFE", ageMs: 4000 },
        { temperature: "bad", humidity: 60, aqi: 60, status: "SAFE", ageMs: 1000 },
      ],
    });
    const out = await res.json();
    assert.strictEqual(out.accepted, 3);
    assert.strictEqual(out.rejected, 1);

    const hist = await (await fetch(s.url + "/api/history")).json();
    assert.deepStrictEqual(hist.map((r) => r.aqi), [50, 40, 60]);          // oldest first
    assert.ok(hist[0].timestamp < hist[1].timestamp && hist[1].timestamp < hist[2].timestamp);
    assert.ok(Date.now() - hist[0].timestamp > 110000);

    assert.strictEqual((await post(s.url + "/data/batch", { readings: [] })).status, 400);
  } finally { s.stop(); }
});

test("access control: device key and dashboard login", async () => {
  const s = await startServer({ DEVICE_KEY: "k3y", DASHBOARD_USER: "admin", DASHBOARD_PASS: "pa:ss" });
  try {
    const basic = "Basic " + Buffer.from("admin:pa:ss").toString("base64");

    assert.strictEqual((await fetch(s.url + "/")).status, 401);                          // dashboard is closed
    assert.strictEqual((await fetch(s.url + "/data")).status, 401);
    assert.strictEqual((await fetch(s.url + "/", { headers: { Authorization: basic } })).status, 200);
    assert.strictEqual((await fetch(s.url + "/", { headers: { Authorization: "Basic " + Buffer.from("admin:nope").toString("base64") } })).status, 401);

    assert.strictEqual((await post(s.url + "/data", reading())).status, 401);            // no key
    assert.strictEqual((await post(s.url + "/data", reading(), { "x-api-key": "wrong" })).status, 401);
    assert.strictEqual((await post(s.url + "/data", reading(), { "x-api-key": "k3y" })).status, 200);   // board
    assert.strictEqual((await post(s.url + "/data", reading(), { Authorization: basic })).status, 200); // browser USB forward
    assert.strictEqual((await post(s.url + "/data/batch", { readings: [reading()] }, { "x-api-key": "k3y" })).status, 200);
  } finally { s.stop(); }
});

test("saved readings come back after a restart", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "econet-persist-"));
  let s = await startServer({ DATA_DIR: dataDir });
  await post(s.url + "/data", reading({ aqi: 77 }));
  s.stop();
  await new Promise((r) => setTimeout(r, 200));
  s = await startServer({ DATA_DIR: dataDir });
  try {
    const hist = await (await fetch(s.url + "/api/history")).json();
    assert.strictEqual(hist.length, 1);
    assert.strictEqual(hist[0].aqi, 77);
  } finally { s.stop(); }
});

test("alerts fire for real sensors only, once per cooldown, with the reason", async () => {
  const s = await startServer();
  try {
    const alert = { status: "ALERT", aqi: 180, temperature: 40, humidity: 30 };
    await post(s.url + "/data", reading({ ...alert, sensors: "simulated" }));
    await post(s.url + "/data", reading({ node: "N2", ...alert }));
    await post(s.url + "/data", reading({ node: "N2", ...alert }));
    await new Promise((r) => setTimeout(r, 200));
    const alerts = s.logs().split("\n").filter((l) => l.startsWith("ALERT:"));
    assert.strictEqual(alerts.length, 1);
    assert.match(alerts[0], /N2/);
    assert.match(alerts[0], /Why: aqi/);
  } finally { s.stop(); }
});

test("a high AQI alerts on its own, even when the model says SAFE, and stays quiet below the limit", async () => {
  const s = await startServer({ AQI_ALERT: "150" });
  try {
    await post(s.url + "/data", reading({ node: "Low", aqi: 149 }));
    await post(s.url + "/data", reading({ node: "High", aqi: 150 }));                            // status SAFE, AQI at the limit
    await new Promise((r) => setTimeout(r, 200));
    const alerts = s.logs().split("\n").filter((l) => l.startsWith("ALERT:"));
    assert.strictEqual(alerts.length, 1);
    assert.match(alerts[0], /High/);
    assert.match(alerts[0], /High AQI: 150 \(alert level 150\)/);
    assert.doesNotMatch(alerts[0], /Why:/);                                                      // the tree did not say ALERT

    const info = await (await fetch(s.url + "/api/info")).json();
    assert.strictEqual(info.aqiAlert, 150);
  } finally { s.stop(); }
});

test("AQI_ALERT=0 turns the AQI-only alert off", async () => {
  const s = await startServer({ AQI_ALERT: "0" });
  try {
    await post(s.url + "/data", reading({ aqi: 400 }));
    await new Promise((r) => setTimeout(r, 200));
    assert.strictEqual(s.logs().split("\n").filter((l) => l.startsWith("ALERT:")).length, 0);
  } finally { s.stop(); }
});

test("node locations: pin, browser location, clear, validation and restart", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "econet-loc-"));
  let s = await startServer({ DATA_DIR: dataDir });
  const put = (id, body) => fetch(`${s.url}/api/nodes/${id}/location`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const getNode = async (id) => (await (await fetch(s.url + "/api/nodes")).json()).find((n) => n.node === id);
  try {
    await post(s.url + "/data", reading({ node: "Bare" }));                                       // no position anywhere
    await post(s.url + "/data", reading({ node: "Fw", lat: 12.97, lon: 77.59 }));                  // position from firmware

    assert.strictEqual((await getNode("Bare")).lat, undefined);
    assert.strictEqual((await getNode("Fw")).locSource, "device");

    // browser location with an accuracy circle
    const ok = await put("Bare", { lat: 12.9716, lon: 77.5946, source: "browser", accuracy: 38.4 });
    assert.strictEqual(ok.status, 200);
    let n = await getNode("Bare");
    assert.deepStrictEqual([n.lat, n.lon, n.locSource, n.locAccuracy], [12.9716, 77.5946, "browser", 38]);

    // a pin wins over the firmware position, and the accuracy of an earlier source does not leak
    await put("Fw", { lat: 13, lon: 77.6 });
    n = await getNode("Fw");
    assert.deepStrictEqual([n.lat, n.lon, n.locSource, n.locAccuracy], [13, 77.6, "manual", undefined]);

    // validation
    assert.strictEqual((await put("Bare", { lat: 91, lon: 0 })).status, 400);
    assert.strictEqual((await put("Bare", { lat: 0, lon: 181 })).status, 400);
    assert.strictEqual((await put("Bare", { lat: "x", lon: 0 })).status, 400);
    assert.strictEqual((await put("Bare", { lat: null, lon: 0 })).status, 400);
    assert.strictEqual((await put("Bare", {})).status, 400);
    assert.strictEqual((await put("Ghost", { lat: 1, lon: 1 })).status, 404);                      // never reported
    assert.strictEqual((await put("Bare", { lat: 0, lon: 0 })).status, 200);                       // 0,0 is a valid point
    await put("Bare", { lat: 12.9716, lon: 77.5946, source: "browser", accuracy: 38 });

    // survives a restart (nodes come back from readings.csv, pins from locations.json)
    s.stop();
    await new Promise((r) => setTimeout(r, 200));
    s = await startServer({ DATA_DIR: dataDir });
    n = await getNode("Bare");
    assert.deepStrictEqual([n.lat, n.lon, n.locSource], [12.9716, 77.5946, "browser"]);

    // clearing the pin falls back to the firmware position when there is one, else to nothing
    await post(s.url + "/data", reading({ node: "Fw", lat: 12.97, lon: 77.59 }));
    await fetch(`${s.url}/api/nodes/Fw/location`, { method: "DELETE" });
    await fetch(`${s.url}/api/nodes/Bare/location`, { method: "DELETE" });
    assert.strictEqual((await getNode("Fw")).locSource, "device");
    assert.strictEqual((await getNode("Bare")).lat, undefined);
  } finally { s.stop(); }
});

test("setting a location needs the dashboard login when one is configured", async () => {
  const s = await startServer({ DASHBOARD_USER: "admin", DASHBOARD_PASS: "pw" });
  try {
    const basic = "Basic " + Buffer.from("admin:pw").toString("base64");
    await post(s.url + "/data", reading(), { Authorization: basic });
    const body = JSON.stringify({ lat: 1, lon: 2 });
    const url = s.url + "/api/nodes/Node001/location";
    assert.strictEqual((await fetch(url, { method: "PUT", headers: { "Content-Type": "application/json" }, body })).status, 401);
    assert.strictEqual((await fetch(url, { method: "DELETE" })).status, 401);
    assert.strictEqual((await fetch(url, { method: "PUT", headers: { "Content-Type": "application/json", Authorization: basic }, body })).status, 200);
  } finally { s.stop(); }
});

test("alert text carries a map link when the node has a position", async () => {
  const s = await startServer({ AQI_ALERT: "150" });
  try {
    await post(s.url + "/data", reading({ node: "Placed", lat: 12.9716, lon: 77.5946, aqi: 170 }));
    await post(s.url + "/data", reading({ node: "Unplaced", aqi: 170 }));
    await new Promise((r) => setTimeout(r, 200));
    const alerts = s.logs().split("\n").filter((l) => l.startsWith("ALERT:"));
    assert.strictEqual(alerts.length, 2);
    assert.match(alerts.find((l) => /Placed/.test(l) && !/Unplaced/.test(l)), /Map: https:\/\/www\.openstreetmap\.org\/\?mlat=12\.9716&mlon=77\.5946/);
    assert.doesNotMatch(alerts.find((l) => /Unplaced/.test(l)), /Map:/);
  } finally { s.stop(); }
});
