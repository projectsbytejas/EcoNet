# EcoNet

Edge-AI environment monitor. An ESP32 reads temperature, humidity and AQI. It classifies each reading as **SAFE / MODERATE / ALERT** on the board itself, using a decision tree exported to `model.h`. A web dashboard shows the readings live.

```
EcoNetWeb/
├── EcoNetAI/            Python: generate data → train → evaluate → export model.h
│   ├── blend_real_data.py   add real air-quality data to the training set
│   └── evaluate_model.py    accuracy, per-class results, confusion matrix
├── EcoNetFW/EcoNet/
│   ├── EcoNet.ino       ESP32 firmware (sensors, OLED, LEDs, on-device prediction, Wi-Fi with offline buffer)
│   └── model.h          exported decision tree (predictRisk)
├── lib/model.js         reads model.h in JavaScript (explanations, version check)
├── public/              dashboard (live map, AQI alerts, rules, trend, charts)
├── tools/               simulate.js (fake nodes), power_estimate.js
├── test/                npm test
├── docs/COST_AND_POWER.md
└── server.js            Express server: dashboard + API
```

## Run the dashboard

```bash
npm install
npm start            # open http://localhost:3000
```

## Connect the ESP32

Flash `EcoNetFW/EcoNet/EcoNet.ino`. It needs the Adafruit SSD1306 and Adafruit GFX libraries. Every 2 seconds the board prints one JSON line at 115200 baud:

```json
{"node":"Node001","temperature":31,"humidity":62,"aqi":48,"status":"SAFE","model":"1.1"}
```

There are two ways to get that line into the dashboard.

**1. USB cable (Web Serial, no Wi-Fi needed)**
1. Plug the ESP32 into the computer running the dashboard.
2. Open `http://localhost:3000` in **Chrome or Edge**, choose **USB cable**, then click **Connect ESP32** and pick the board's port.
3. Close the Arduino Serial Monitor first, because only one program can hold the port.

*Also save to server* keeps a copy on the server, so the Server feed view and other screens see it too. The dashboard also understands the old multi-line `printSerial()` format.

**2. Wi-Fi (board posts to the server)**
1. Run `npm start`. It prints the address the ESP32 should use, for example `http://192.168.1.10:3000/data`.
2. In `EcoNet.ino`, set `ENABLE_WIFI 1` and fill in `WIFI_SSID`, `WIFI_PASS` and `SERVER_URL`, then flash the board.
3. Choose **Server feed** in the dashboard. The board and the computer must be on the same network.

## API

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/data` | ESP32 sends a reading: `{ temperature, humidity, aqi, status, node?, model? }`. Bad data gets a 400 |
| `GET` | `/data` | Latest reading plus `online` (false if nothing has arrived for 10 s) |
| `POST` | `/data/batch` | Readings the board kept while offline: `{ node, model?, sensors?, readings: [{ temperature, humidity, aqi, status, ageMs }] }`. `ageMs` is how long ago each was taken, so they are stored at their real time (up to 100 per call) |
| `GET` | `/api/history?limit=120&node=Node001` | Recent readings, oldest first (up to 1000 kept in memory, all nodes together) |
| `GET` | `/api/nodes` | Latest reading of every node, with `online`, optional `name`, `lat`, `lon`, `locSource` (`device`, `manual` or `browser`), `locAccuracy` (metres, browser only) and `modelOutdated` |
| `PUT` | `/api/nodes/:node/location` | Pin a node on the map: `{ lat, lon, source?: "manual" \| "browser", accuracy? }`. The node must have reported once. Needs the dashboard login when one is set |
| `DELETE` | `/api/nodes/:node/location` | Remove the pin; the node falls back to the position in its firmware, if any |
| `GET` | `/api/explain?temperature=&humidity=&aqi=` | The tree rules that fired: `{ status, steps: [{ feature, op, threshold, value }], text }` |
| `GET` | `/api/export.csv` | All saved readings as a CSV download |
| `GET` | `/api/info` | `model.h` version, leaves, depth, `aqiAlert` (the server's AQI alert level) and whether the dashboard login is on |
| `GET` | `/model/decision_tree.png` | The trained tree image from `EcoNetAI/` |

## Try it without hardware

```bash
npm start
npm run simulate     # in a second terminal
```

The simulator uses the same value ranges as `simulateEnvironment()` in the firmware. Its predictions come from the real `model.h`. Its readings are marked simulated, so untick **Real sensors only** in the dashboard to see them.

```bash
npm run simulate:multi      # 3 nodes with map positions; NODES=8 npm run simulate for more
npm run simulate:many       # 12 nodes scattered across Bengaluru; NODES=40 is the maximum
```

## Retraining the model

```bash
cd EcoNetAI
python dataset_generator.py
python train_model.py
python export_model.py 1.2 > ../EcoNetFW/EcoNet/model.h     # 1.2 = the version shown on the dashboard
```

`export_model.py` now writes the `#define MODEL_VER` line itself (pass the version as its first argument). Reflash the board afterwards: the dashboard flags any node still running an older version.

## Real sensors

In `EcoNetFW/EcoNet/EcoNet.ino` set `USE_REAL_SENSORS 1`. Install the **DHT sensor library** (Adafruit) and **Adafruit Unified Sensor** in the Arduino IDE.

| Part | ESP32 pin |
|---|---|
| DHT22 data | GPIO 4 (10k pull-up to 3.3 V) |
| MQ-135 AO | GPIO 35, through a voltage divider (the MQ-135 outputs up to 5 V, the ESP32 ADC allows 3.3 V) |

The MQ-135 is a gas sensor, so its AQI value is indicative. Let it warm up, then set `AQI_CLEAN_RAW` to the raw reading in clean air. Use a PMS5003 if you need true PM2.5.

## Alerts

### In the dashboard (high AQI)

The **Alert me when AQI reaches** bar sits under the hero card. When any online node reaches that AQI (default **150**, "Unhealthy"; presets for 100, 150 and 200):

- a red banner stays at the top of the page, naming the worst site, with **Show on map** and **Dismiss**
- the page title changes to `⚠ AQI 182 · EcoNet`, so it shows on a background tab
- a three-tone beep plays (untick **Sound** to silence it)
- a desktop notification appears if you tick **Desktop notification** and allow it

It alerts once per episode: AQI has to drop 10 points below the level before the next alert can fire, so a reading that hovers around the limit does not keep re-alerting. While a site stays above the level and the banner is not dismissed, the sound and notification repeat every 5 minutes. Offline nodes never alert. **Test alert** shows what it looks like. The level, sound and notification choices are remembered per browser.

Notes: browsers only allow sound after you have clicked on the page once (the bar tells you), and desktop notifications and browser location only work on `https` or `http://localhost`, not on a plain `http://192.168.x.x` address. Alerts follow the **Real sensors only** box, like everything else on the page.

### From the server (Telegram)

When a node starts alerting, the server logs it and, if configured, sends a Telegram message (at most once per node every 5 minutes). A node starts alerting when the model says ALERT **or** its AQI reaches `AQI_ALERT`. The message includes a map link when the node has a position.

```bash
export TELEGRAM_BOT_TOKEN=123456:ABC...     # from @BotFather
export TELEGRAM_CHAT_ID=987654321           # your chat id
export AQI_ALERT=150                        # default 150; 0 = only the model's ALERT status
npm start
```

The dashboard starts with the same level as `AQI_ALERT` until you choose another in that browser.

## Saved history

Every reading is appended to `data/readings.csv`. The last 1000 are reloaded when the server restarts, so the dashboard keeps its trend. The file is git-ignored.

## Model evaluation

```bash
cd EcoNetAI
python evaluate_model.py     # accuracy, per-class precision/recall, model.h size, confusion_matrix.png
```

## Real vs simulated readings

The board now sends `"sensors":"real"` (DHT22 + MQ-135) or `"sensors":"simulated"` with every reading. The dashboard shows which one in the **Sensors** field and, by default, hides simulated readings (**Real sensors only** is ticked). Untick it to see `npm run simulate` data. Alerts are only sent for real readings. If the DHT22 cannot be read, the board shows an error on the OLED and sends nothing rather than showing made-up numbers.

## Live map and sites

The **Live map** shows every node that has a position on an OpenStreetMap map. Pins take the node's status colour, the selected node has a ring, and a pin pulses while its AQI is at or above the alert level. Click a pin or a node card to show that node's charts, readings and rules.

The ESP32 has no GPS, so a position is always one you state. There are three ways, and the panel next to the map says which one a node uses:

| Source | How | Shown as |
|---|---|---|
| **Firmware** | In `EcoNet2.ino` set `NODE_HAS_LOCATION 1`, `NODE_LAT` and `NODE_LON` (and `NODE_NAME`) | exact pin |
| **Pinned by you** | **Place on map**, then click the map. Saved on the server in `data/locations.json` and wins over the firmware position | exact pin |
| **This computer** | **Use my location** takes the browser's location, which is approximate (Wi-Fi/IP based, usually tens of metres to a few km). Fine when the board sits next to the computer | pin plus a circle showing the accuracy |

**Clear pin** goes back to the firmware position, if there is one. Browser location needs `https` or `http://localhost`.

The map needs internet for Leaflet (loaded from unpkg) and the map tiles. Without them the page still works and shows the sites as a schematic layout (latitude and longitude scaled to fit, not a street map). OpenStreetMap's public tile server is meant for light use; for a busy deployment point `map.js` at your own tile provider.

## Why this prediction?

`lib/model.js` reads `model.h` and the dashboard asks `/api/explain` for the rules that fired for the latest reading, for example *AQI above 70.5 → AQI at most 122.5 → Temperature above 33.55 °C → Moderate*. Telegram alerts include the same reason. If the board's status differs from the server's copy of the model, the dashboard says so: the board is probably running an older `model.h`.

## Trend

The AQI chart shows a short-term trend: a straight-line fit over the last 10 minutes (at least 8 readings spanning 30 seconds). It warns when AQI is on course to pass 100 or 150 within 30 minutes. When the readings are too scattered to support a trend it says so instead of guessing. It is a simple extrapolation, not a forecast model.

## Offline buffering

With `ENABLE_WIFI 1`, the board keeps up to 300 readings in RAM (10 minutes at one every 2 s) whenever Wi-Fi or the server is unreachable, and sends them oldest first to `/data/batch` once the link is back. Each carries its age, so the server stores it at the time it was measured and the charts show no gap. After a failed send the board waits 10 seconds before trying the network again, and it reconnects Wi-Fi by itself. The OLED shows `Q:n` while readings are waiting and `W` when Wi-Fi is down. Readings do not survive a power cut (RAM only).

## Access control

Both are optional and off by default:

```bash
export DEVICE_KEY=change-me               # boards must send header x-api-key: change-me
export DASHBOARD_USER=admin               # browsers must log in
export DASHBOARD_PASS=a-long-passphrase
npm start
```

Set `DEVICE_KEY` in `EcoNet.ino` to the same value. Posting readings needs the device key or the dashboard login (so USB forwarding from a logged-in browser still works). Basic auth is not encrypted: put the server behind HTTPS (a reverse proxy such as Caddy or nginx) before exposing it to the internet.

## Training on real data

```bash
cd EcoNetAI
python blend_real_data.py --input my_station.csv --pm25 pm25 --temperature temp --humidity rh --scale cpcb
python train_model.py && python evaluate_model.py
python export_model.py 1.2 > ../EcoNetFW/EcoNet/model.h
```

Real data rarely has SAFE/MODERATE/ALERT labels, so rows are labelled with the same risk formula as `dataset_generator.py` (or with your own `--label-column`). The model therefore still learns that formula; real data gives it realistic temperature, humidity and AQI combinations. The original dataset is saved as `dataset_synthetic.csv`. `python test_blend.py` checks the script.

## Power and cost

`npm run power` estimates energy, battery and solar size for a node. See [docs/COST_AND_POWER.md](docs/COST_AND_POWER.md).

## Tests

```bash
npm test                    # model parser, trend, alert logic, API, batch sync, access control, alerts, locations
python EcoNetAI/test_blend.py
```

## Not included

- **Over-the-air model updates.** The tree is compiled into the firmware as C code, so a new model needs a reflash. The dashboard flags nodes on an old version. OTA would need the firmware to read the tree from data instead.
- **MQTT.** HTTP is used for everything. MQTT needs a broker and an extra npm package.
- **Deep sleep.** The firmware stays awake. `npm run power` shows what sleeping would save.
