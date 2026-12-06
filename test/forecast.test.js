const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");

async function load() {
  const code = fs.readFileSync(path.join(__dirname, "..", "public", "forecast.js"), "utf8");
  return import("data:text/javascript;base64," + Buffer.from(code).toString("base64"));
}

const series = (fn, n = 30, stepMs = 2000) => Array.from({ length: n }, (_, i) => ({ t: i * stepMs, v: fn(i) }));

test("a steady climb is rising and predicts when AQI passes 100", async () => {
  const { forecast, describeForecast } = await load();
  // +2 AQI every 2 s = 60 per minute would be extreme; use +0.5 per reading = 15/min
  const f = forecast(series((i) => 40 + i * 0.5));
  assert.ok(f.ok && f.reliable);
  assert.strictEqual(f.direction, "rising");
  assert.ok(Math.abs(f.slope - 15) < 0.5, `slope ${f.slope}`);
  assert.strictEqual(f.crossings[0].threshold, 100);
  assert.match(describeForecast(f), /May pass 100/);
});

test("a flat line is steady and warns about nothing", async () => {
  const { forecast } = await load();
  const f = forecast(series(() => 55));
  assert.strictEqual(f.direction, "steady");
  assert.strictEqual(f.crossings.length, 0);
});

test("random scatter is reported as no clear trend, not a guess", async () => {
  const { forecast, describeForecast } = await load();
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const f = forecast(series(() => 25 + rnd() * 120, 60));
  assert.strictEqual(f.reliable, false);
  assert.match(describeForecast(f), /No clear trend/);
});

test("too few points asks for more data", async () => {
  const { forecast } = await load();
  assert.strictEqual(forecast(series((i) => i, 3)).reason, "not-enough-data");
  assert.strictEqual(forecast([]).reason, "no-data");
});

test("a falling series never warns about crossing upward", async () => {
  const { forecast } = await load();
  const f = forecast(series((i) => 140 - i * 0.5));
  assert.strictEqual(f.direction, "falling");
  assert.strictEqual(f.crossings.length, 0);
});

test("a burst of readings in a few milliseconds is not a trend", async () => {
  const { forecast } = await load();
  const f = forecast(series((i) => 40 + i * 3, 25, 1));   // 25 readings, 1 ms apart
  assert.strictEqual(f.ok, false);
  assert.strictEqual(f.reason, "not-enough-data");
});
