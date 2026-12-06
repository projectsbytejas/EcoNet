# Cost and power for one EcoNet node

Everything here is an estimate from typical datasheet figures and rough market prices. Measure your own node with a USB power meter and check current prices before quoting either in a report.

## Bill of materials (one node)

| Part | Qty | Approx. price (₹) |
|---|---|---|
| ESP32 dev board | 1 | 450 – 700 |
| DHT22 temperature and humidity sensor | 1 | 250 – 450 |
| MQ-135 gas sensor module | 1 | 150 – 300 |
| SSD1306 0.96" OLED (I2C) | 1 | 200 – 350 |
| LEDs, resistors, voltage divider, wires, breadboard | – | 100 – 250 |
| 5 V USB supply and cable | 1 | 150 – 300 |
| **Total** | | **about 1,300 – 2,350** |

Prices vary by seller and change often. A PMS5003 (true PM2.5) adds roughly the cost of the rest of the node again.

## Power

Run `npm run power` (or flags: `--sun-hours=4.5 --autonomy-days=2 --interval=60 --sleep=1`).

With the current firmware (always awake, MQ-135 heater always on):

| | |
|---|---|
| Average current at 5 V | about 275 mA (1.4 W) |
| Energy per day | about 33 Wh |
| Battery for 2 days without sun | about 82 Wh (8 × 3000 mAh 18650 cells) |
| Solar panel (4.5 peak sun hours, 60% system efficiency) | about 12 W |
| 10,000 mAh power bank | under 1 day |

Where it goes: the MQ-135 heater (about 150 mA) uses more than the ESP32 itself (about 100 mA with Wi-Fi). The DHT22 is negligible.

## What would make it battery-friendly

- **Sleep between readings.** At one reading per minute, with the heater powered through a transistor only while warming up, the estimate drops to about 108 mA average, 13 Wh per day and a 5 W panel (`npm run power -- --sleep=1 --interval=60`). The firmware does not do this yet.
- **Use a sensor that can sleep.** A PMS5003 has a sleep mode; the MQ-135 heater needs a warm-up of several minutes to be trustworthy, which limits how much sleeping helps.
- **Send less.** Wi-Fi transmission is the other large cost. Sending every 30 to 60 seconds, or only when the status changes, cuts it. Edge inference helps here: the board decides locally, so it needs the network only to report.
- **Mains or a power bank for the prototype.** For a demo, USB power is simplest and the numbers above do not matter.

## Assumptions

- Currents are typical datasheet-level values at a 5 V rail. Your regulator, board and sensor batch will differ.
- Deep-sleep current of a dev board is dominated by its regulator and USB chip (several mA), not the ESP32 chip itself (microamps).
- Solar sizing uses 4.5 peak sun hours per day and 60% overall efficiency. Use your location's figure.
