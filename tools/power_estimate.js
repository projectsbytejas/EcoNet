// Rough power budget for one EcoNet node, to size a battery and solar panel.
//
//   node tools/power_estimate.js
//   node tools/power_estimate.js --sun-hours=4.5 --autonomy-days=2 --interval=60 --sleep=1
//
// The currents are typical datasheet-level figures, not measurements of your
// board. Measure your own node with a USB power meter and edit CURRENT_MA.

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => a.replace(/^--/, "").split("=")).map(([k, v]) => [k, v === undefined ? "1" : v])
);

const num = (key, fallback) => (Number.isFinite(Number(args[key])) && args[key] !== undefined ? Number(args[key]) : fallback);

const SUPPLY_V = 5;                         // everything below is quoted at the 5 V rail
const INTERVAL_S = num("interval", 2);      // seconds between readings
const SLEEP = num("sleep", 0) === 1;        // deep sleep between readings (needs a warm-up for MQ-135)
const SUN_HOURS = num("sun-hours", 4.5);    // peak sun hours per day (check your location)
const AUTONOMY_DAYS = num("autonomy-days", 2);
const SYSTEM_EFFICIENCY = num("efficiency", 0.6);   // panel angle, dirt, charge controller, boost converter
const WARMUP_S = num("warmup", 20);         // MQ-135 heater time before a trustworthy reading (sleep mode only)

// mA at 5 V (typical)
const CURRENT_MA = {
  "ESP32 dev board, Wi-Fi on": 100,
  "ESP32 dev board, deep sleep (board regulator + USB chip)": 5,
  "MQ-135 heater (always on)": 150,
  "DHT22": 1.5,
  "SSD1306 OLED": 15,
  "LEDs (one lit)": 8,
};

const active =
  CURRENT_MA["ESP32 dev board, Wi-Fi on"] + CURRENT_MA["MQ-135 heater (always on)"] +
  CURRENT_MA["DHT22"] + CURRENT_MA["SSD1306 OLED"] + CURRENT_MA["LEDs (one lit)"];

let averageMa = active;
let mode = "always on";

if (SLEEP) {
  // awake only long enough to warm the MQ-135, read, and send
  const awake = Math.min(INTERVAL_S, WARMUP_S + 3);
  const sleepMa = CURRENT_MA["ESP32 dev board, deep sleep (board regulator + USB chip)"];
  averageMa = (active * awake + sleepMa * (INTERVAL_S - awake)) / INTERVAL_S;
  mode = `deep sleep, awake ${awake}s of every ${INTERVAL_S}s`;
}

const watts = (averageMa / 1000) * SUPPLY_V;
const whPerDay = watts * 24;
const batteryWh = whPerDay * AUTONOMY_DAYS / 0.8;            // keep 20% in reserve
const panelW = whPerDay / (SUN_HOURS * SYSTEM_EFFICIENCY);
const cells18650 = Math.ceil(batteryWh / (3.7 * 3.0));      // 3000 mAh cells

console.log("EcoNet node power estimate (typical figures, not measured)\n");
console.log(`Mode:               ${mode}`);
console.log(`Average current:    ${averageMa.toFixed(0)} mA at ${SUPPLY_V} V  (${watts.toFixed(2)} W)`);
console.log(`Energy per day:     ${whPerDay.toFixed(1)} Wh`);
console.log(`Battery for ${AUTONOMY_DAYS} day(s) without sun:  ${batteryWh.toFixed(0)} Wh  (about ${cells18650} x 3000 mAh 18650 cells)`);
console.log(`Solar panel:        about ${panelW.toFixed(0)} W  (${SUN_HOURS} peak sun hours, ${Math.round(SYSTEM_EFFICIENCY * 100)}% system efficiency)`);
console.log(`Power bank (10000 mAh, ~37 Wh, 80% usable): about ${(37 * 0.8 / whPerDay).toFixed(1)} days`);
console.log("\nBiggest consumers:");
for (const [name, ma] of Object.entries(CURRENT_MA)) {
  if (name.includes("deep sleep")) continue;
  console.log(`  ${name.padEnd(30)} ${String(ma).padStart(5)} mA`);
}
console.log("\nNote: the MQ-135 heater uses more than the ESP32 itself. A PMS5003 (laser PM2.5 sensor)");
console.log("can sleep between readings, which is what makes long battery life realistic.");
