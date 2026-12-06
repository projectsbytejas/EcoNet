const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");

async function load() {
  const code = fs.readFileSync(path.join(__dirname, "..", "public", "alerts.js"), "utf8");
  return import("data:text/javascript;base64," + Buffer.from(code).toString("base64"));
}

const node = (aqi, over = {}) => ({ node: "N1", name: "Lab roof", aqi, online: true, ...over });
const MIN = 60 * 1000;

test("raises once when AQI reaches the threshold, not on every reading", async () => {
  const { createAlertTracker } = await load();
  const t = createAlertTracker({ threshold: 150 });

  assert.strictEqual(t.update([node(149)], 0).raised.length, 0);
  assert.strictEqual(t.update([node(150)], 2000).raised.length, 1);      // reaching it counts
  assert.strictEqual(t.update([node(170)], 4000).raised.length, 0);      // still high: no repeat
  assert.strictEqual(t.update([node(190)], 6000).raised.length, 0);
});

test("hysteresis: hovering around the limit does not re-alert", async () => {
  const { createAlertTracker } = await load();
  const t = createAlertTracker({ threshold: 150, hysteresis: 10 });

  t.update([node(155)], 0);
  assert.strictEqual(t.update([node(145)], 2000).cleared.length, 0);     // below 150 but not below 140
  assert.strictEqual(t.update([node(152)], 4000).raised.length, 0);      // so this is the same episode
  assert.strictEqual(t.update([node(139)], 6000).cleared.length, 1);     // now it has really dropped
  assert.strictEqual(t.update([node(151)], 8000).raised.length, 1);      // a genuinely new episode
});

test("reminds after the interval while still high, never before", async () => {
  const { createAlertTracker } = await load();
  const t = createAlertTracker({ threshold: 150, remindMs: 5 * MIN });

  t.update([node(180)], 0);
  assert.strictEqual(t.update([node(180)], 4 * MIN).remind.length, 0);
  assert.strictEqual(t.update([node(180)], 5 * MIN).remind.length, 1);
  assert.strictEqual(t.update([node(180)], 6 * MIN).remind.length, 0);   // timer restarted
});

test("dismiss hides the banner and silences reminders until the next episode", async () => {
  const { createAlertTracker } = await load();
  const t = createAlertTracker({ threshold: 150, remindMs: MIN });
  const list = [node(180)];

  t.update(list, 0);
  assert.strictEqual(t.active(list).length, 1);
  t.dismiss(["N1"]);
  assert.strictEqual(t.active(list).length, 0);
  assert.strictEqual(t.highCount(list), 1);                               // still above the limit
  assert.strictEqual(t.update(list, 10 * MIN).remind.length, 0);

  t.update([node(100)], 11 * MIN);                                        // drops
  t.update([node(160)], 12 * MIN);                                        // rises again
  assert.strictEqual(t.active([node(160)]).length, 1);
});

test("offline nodes never alert, and coming back still high does not alert twice", async () => {
  const { createAlertTracker } = await load();
  const t = createAlertTracker({ threshold: 150 });

  assert.strictEqual(t.update([node(300, { online: false })], 0).raised.length, 0);
  assert.strictEqual(t.active([node(300, { online: false })]).length, 0);

  t.update([node(160)], 1000);
  t.update([node(160, { online: false })], 2000);                         // goes offline while high
  assert.strictEqual(t.update([node(165)], 3000).raised.length, 0);       // back, same episode
});

test("several nodes: worst first, each tracked on its own", async () => {
  const { createAlertTracker } = await load();
  const t = createAlertTracker({ threshold: 150 });
  const list = [node(160, { node: "A" }), node(210, { node: "B" }), node(80, { node: "C" })];

  const out = t.update(list, 0);
  assert.deepStrictEqual(out.raised.map((n) => n.node), ["A", "B"]);
  assert.deepStrictEqual(t.active(list).map((n) => n.node), ["B", "A"]);
});

test("changing the threshold applies to the next reading; bad values are ignored", async () => {
  const { createAlertTracker } = await load();
  const t = createAlertTracker({ threshold: 150 });

  t.setThreshold(NaN); t.setThreshold(-5); t.setThreshold(0);
  assert.strictEqual(t.threshold, 150);

  assert.strictEqual(t.update([node(120)], 0).raised.length, 0);
  t.setThreshold(100);
  assert.strictEqual(t.update([node(120)], 2000).raised.length, 1);
});

test("removed nodes are forgotten; reset clears everything", async () => {
  const { createAlertTracker } = await load();
  const t = createAlertTracker({ threshold: 150 });

  t.update([node(200)], 0);
  t.update([], 1000);                                                     // node disappeared
  assert.strictEqual(t.update([node(200)], 2000).raised.length, 1);       // new episode

  t.reset();
  assert.strictEqual(t.update([node(200)], 3000).raised.length, 1);
});
