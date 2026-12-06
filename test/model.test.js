const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { createModel, findModelFile } = require("../lib/model");

const root = path.join(__dirname, "..");
const model = createModel(findModelFile(root));

test("model.h parses: version, size and depth", () => {
  assert.match(model.version, /^\d+(\.\d+)*$/);
  assert.ok(model.leaves >= 2);
  assert.ok(model.depth >= 1);
});

test("explanation ends in the same status as predict, with a readable path", () => {
  for (let i = 0; i < 3000; i++) {
    const t = Math.random() * 25 + 15, h = Math.random() * 80 + 15, a = Math.random() * 250;
    const e = model.explain(t, h, a);
    assert.strictEqual(e.status, model.predict(t, h, a));
    assert.ok(e.steps.length >= 1 && e.steps.length <= model.depth);
    for (const s of e.steps) assert.ok(s.op === "<=" ? s.value <= s.threshold : s.value > s.threshold);
  }
});

test("model.h reproduces most labels in dataset.csv (it is a depth-limited tree)", () => {
  const rows = fs.readFileSync(path.join(root, "EcoNetAI", "dataset.csv"), "utf8").trim().split("\n").slice(1);
  let right = 0;
  for (const row of rows) {
    const [t, h, a, , label] = row.split(",");
    if (model.predict(+t, +h, +a) === label) right++;
  }
  assert.ok(right / rows.length > 0.95, `only ${(100 * right / rows.length).toFixed(1)}% match`);
});

test("extreme values give the expected ends of the scale", () => {
  assert.strictEqual(model.predict(25, 70, 30), "SAFE");
  assert.strictEqual(model.predict(40, 30, 190), "ALERT");
});
