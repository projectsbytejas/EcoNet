// Turns the ESP32's serial text into readings.
// Understands two formats:
//   1. One JSON object per line (what the updated EcoNet.ino prints):
//      {"node":"Node001","temperature":31,"humidity":62,"aqi":48,"status":"SAFE","model":"1.1"}
//   2. The original printSerial() block:
//      Temperature : 31 C / Humidity : 62% / AQI : 48 / AI Prediction : SAFE

export const STATUSES = ["SAFE", "MODERATE", "ALERT"];

export function normalizeReading(raw) {
  if (!raw || typeof raw !== "object") return null;

  const temperature = Number(raw.temperature);
  const humidity = Number(raw.humidity);
  const aqi = Number(raw.aqi);
  const status = String(raw.status || "").toUpperCase();

  if (![temperature, humidity, aqi].every(Number.isFinite)) return null;
  if (!STATUSES.includes(status)) return null;

  const lat = raw.lat === undefined || raw.lat === null || raw.lat === "" ? NaN : Number(raw.lat);
  const lon = raw.lon === undefined || raw.lon === null || raw.lon === "" ? NaN : Number(raw.lon);
  const hasLocation = Math.abs(lat) <= 90 && Math.abs(lon) <= 180;

  return {
    node: String(raw.node || "Node001").slice(0, 32),
    name: raw.name ? String(raw.name).slice(0, 40) : undefined,
    lat: hasLocation ? lat : undefined,
    lon: hasLocation ? lon : undefined,
    temperature,
    humidity,
    aqi,
    status,
    model: raw.model ? String(raw.model).slice(0, 16) : undefined,
    sensors: raw.sensors === "real" ? "real" : "simulated",
  };
}

export function createLineParser(onReading, onLine) {
  let buffer = "";
  let block = {};

  function handleLine(line) {
    const text = line.trim();
    if (!text) return;
    if (onLine) onLine(text);

    if (text.startsWith("{")) {
      try {
        const reading = normalizeReading(JSON.parse(text));
        if (reading) onReading(reading);
      } catch {
        /* partial or garbled line — ignore */
      }
      return;
    }

    let m;
    if ((m = text.match(/^Temperature\s*:\s*(-?[\d.]+)/i))) block.temperature = m[1];
    else if ((m = text.match(/^Humidity\s*:\s*(-?[\d.]+)/i))) block.humidity = m[1];
    else if ((m = text.match(/^AQI\s*:\s*(-?[\d.]+)/i))) block.aqi = m[1];
    else if ((m = text.match(/^AI Prediction\s*:\s*(\w+)/i))) {
      block.status = m[1];
      const reading = normalizeReading(block);
      if (reading) onReading(reading);
      block = {};
    }
  }

  return {
    push(chunk) {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf("\n")) >= 0) {
        handleLine(buffer.slice(0, index).replace(/\r$/, ""));
        buffer = buffer.slice(index + 1);
      }
      if (buffer.length > 4096) buffer = ""; // never grow without bound
    },
  };
}
