// Sends fake ESP32 readings to the EcoNet server so the dashboard can be
// tried without hardware. Predictions come from the real model.h.
//
//   npm run simulate                       -> 1 node to http://localhost:3000/data
//   npm run simulate:multi                 -> 3 nodes with map positions
//   npm run simulate:many                  -> 12 nodes scattered across Bengaluru (up to 40)
//   NODES=5 SERVER=http://192.168.1.10:3000 DEVICE_KEY=secret npm run simulate

const path = require("path");
const { createModel, findModelFile } = require("../lib/model");

const SERVER = (process.env.SERVER || "http://localhost:3000").replace(/\/$/, "");
const NODES = Math.max(1, Math.min(Number(process.env.NODES) || 1, 40));
const DEVICE_KEY = process.env.DEVICE_KEY;

const model = createModel(findModelFile(path.join(__dirname, "..")));
const version = model.version;
const rand = (min, max) => Math.floor(Math.random() * (max - min)) + min; // like Arduino random()

// Demo sites scattered across Bengaluru (not a grid). The list is ordered so that any
// NODES count (up to 40) is already spread over the whole city; a little repeatable
// jitter keeps the pins from sitting exactly on the locality centres.
const PLACES = [
    ["Cubbon Park", 12.9758, 77.6047], ["Whitefield", 12.9698, 77.7500], ["Yelahanka", 13.1007, 77.5963],
    ["Electronic City", 12.8452, 77.6602], ["Peenya", 13.0329, 77.5200], ["Kengeri", 12.9170, 77.4830],
    ["Hennur", 13.0400, 77.6400], ["Bannerghatta Road", 12.8890, 77.5970], ["Marathahalli", 12.9569, 77.7011],
    ["Rajajinagar", 12.9910, 77.5520], ["Banashankari", 12.9255, 77.5468], ["KR Puram", 13.0075, 77.6960],
    ["Hebbal", 13.0358, 77.5970], ["Jayanagar", 12.9250, 77.5938], ["Indiranagar", 12.9784, 77.6408],
    ["Yeshwanthpur", 13.0285, 77.5409], ["HSR Layout", 12.9116, 77.6474], ["Malleswaram", 13.0035, 77.5643],
    ["Sarjapur", 12.9010, 77.6870], ["Nagarbhavi", 12.9600, 77.5110], ["Jalahalli", 13.0480, 77.5380],
    ["Koramangala", 12.9352, 77.6245], ["Mahadevapura", 12.9910, 77.6950], ["Basavanagudi", 12.9422, 77.5738],
    ["Banaswadi", 13.0140, 77.6510], ["JP Nagar", 12.9063, 77.5857], ["Vijayanagar", 12.9719, 77.5300],
    ["Bellandur", 12.9304, 77.6784], ["RT Nagar", 13.0210, 77.5950], ["Domlur", 12.9610, 77.6387],
    ["Kanakapura Road", 12.8700, 77.5500], ["Hesaraghatta Road", 13.0700, 77.4950], ["Hoodi", 12.9930, 77.7150],
    ["Bommanahalli", 12.9082, 77.6240], ["Sahakar Nagar", 13.0620, 77.5880], ["Rajarajeshwari Nagar", 12.9270, 77.5190],
    ["Kalyan Nagar", 13.0280, 77.6400], ["Ulsoor", 12.9810, 77.6200], ["Hulimavu", 12.8750, 77.6050], ["Thanisandra", 13.0580, 77.6300]
];

// Same jitter every run, so a node keeps its place when the simulator restarts.
let seed = 42;
const jitter = () => { seed = (seed * 1664525 + 1013904223) % 4294967296; return (seed / 4294967296 - 0.5) * 0.012; };

const SITES = Array.from({ length: NODES }, (_, i) => ({
    node: `Node${String(i + 1).padStart(3, "0")}`,
    name: PLACES[i][0],
    ...(NODES > 1 ? { lat: +(PLACES[i][1] + jitter()).toFixed(5), lon: +(PLACES[i][2] + jitter()).toFixed(5) } : {})
}));

let tick = 0;

async function send(site, index) {
    // same ranges as simulateEnvironment() in EcoNet.ino; one site at a time has an "emergency"
    const temperature = rand(24, 39);
    const humidity = rand(40, 86);
    const emergency = tick % 20 === 0 && index === Math.floor(tick / 20) % NODES;
    const aqi = emergency ? rand(170, 221) : Math.random() < 0.85 ? rand(25, 90) : rand(90, 150);
    const status = model.predict(temperature, humidity, aqi);

    const body = { ...site, temperature, humidity, aqi, status, model: version, sensors: "simulated" };

    try {
        const res = await fetch(`${SERVER}/data`, {
            method: "POST",
            headers: { "Content-Type": "application/json", ...(DEVICE_KEY ? { "x-api-key": DEVICE_KEY } : {}) },
            body: JSON.stringify(body)
        });
        console.log(res.ok ? "sent" : `HTTP ${res.status}`, JSON.stringify(body));
    } catch (err) {
        console.log(`Cannot reach ${SERVER} (${err.message}). Is "npm start" running?`);
    }
}

function round() {
    tick++;
    SITES.forEach((site, i) => send(site, i));
}

console.log(`Simulating ${NODES} ESP32 node${NODES > 1 ? "s" : ""} -> ${SERVER}/data every 2 s (Ctrl+C to stop)`);
round();
setInterval(round, 2000);
