#include <Wire.h>
#include <Adafruit_GFX.h>
#include <Adafruit_SSD1306.h>
#include "model.h"

// ---------- Dashboard link ----------
// USB:   the dashboard reads the JSON line printed every 2 s (Web Serial, 115200 baud).
// Wi-Fi: set ENABLE_WIFI to 1 and fill in the values below; the board then POSTs
//        each reading to the EcoNet server (npm start prints the exact URL).
#define ENABLE_WIFI 0
#define PRINT_HUMAN_READABLE 0   // 1 = also print the old multi-line block

const char* WIFI_SSID   = "wifiname";
const char* WIFI_PASS   = "";
// Must be the computer's LAN address (not localhost) and end in /data.
// `npm start` prints the exact URL.
const char* SERVER_URL  = "http://172.16.7.224:3000/data";

// Only needed when the server sets DEVICE_KEY. Must match it exactly.
const char* DEVICE_KEY  = "";

// While Wi-Fi or the server is down the board keeps readings in RAM and sends
// them in batches once the link is back (oldest are dropped when full).
// 300 readings = 10 minutes at one reading every 2 s.
#define BUFFER_SIZE 300
#define BATCH_SIZE  20

// ---------- Sensors ----------
// This version uses a REAL DHT11 for temperature/humidity.
// AQI is SIMULATED for demonstration; the MQ gas sensor is not read.
#define USE_REAL_SENSORS 1
#define DHT_PIN 4        // DHT11 DATA pin -> ESP32 GPIO 4

#define NODE_ID "Node001"

// Optional: a friendly name and a position, so the dashboard can place this
// node on its Sites map. Set NODE_HAS_LOCATION to 1 and fill in NODE_LAT/NODE_LON.
#define NODE_NAME ""
#define NODE_HAS_LOCATION 0
#define NODE_LAT 12.9716
#define NODE_LON 77.5946

#if USE_REAL_SENSORS
#define SENSORS_LABEL "mixed"       // real DHT11 + simulated AQI
#else
#define SENSORS_LABEL "simulated"
#endif

#if ENABLE_WIFI
#include <WiFi.h>
#include <HTTPClient.h>
#endif

#if USE_REAL_SENSORS
#include <DHT.h>          // "DHT sensor library" by Adafruit (+ Adafruit Unified Sensor)
DHT dht(DHT_PIN, DHT11);
#endif

// ---------- OLED ----------
#define SCREEN_WIDTH 128
#define SCREEN_HEIGHT 64
#define OLED_RESET -1
#define SCREEN_ADDRESS 0x3C

Adafruit_SSD1306 display(SCREEN_WIDTH, SCREEN_HEIGHT, &Wire, OLED_RESET);

// ---------- Pins ----------
#define GREEN_LED 18
#define RED_LED 19
#define BOOT_BUTTON 0
#define ALERT_BUTTON 27   // Push button between GPIO 27 and GND

// ---------- Variables ----------
int temperature = 30;
int humidity = 60;
int aqi = 45;

String status = "SAFE";

unsigned long sensorTimer = 0;
unsigned long blinkTimer = 0;

bool blinkState = false;

// True after the external alert button is pressed; included in the next reading.
bool manualAlertPending = false;

#if ENABLE_WIFI
// ---------- Offline buffer ----------
struct BufferedReading {
  int16_t temperature;
  int16_t humidity;
  int16_t aqi;
  uint8_t status;          // 0 SAFE, 1 MODERATE, 2 ALERT
  bool manualAlert;        // button alert flag
  uint32_t takenAt;        // millis() when it was measured
};

BufferedReading readingBuffer[BUFFER_SIZE];
int bufferHead = 0;        // index of the oldest buffered reading
int bufferCount = 0;
unsigned long retryAt = 0; // after a failed send, wait before trying the network again
#endif

#include "offline_mode.h"   // ESP-NOW neighbour mesh (needs retryAt, display, NODE_ID from above)

//--------------------------------------------------
// Boot Screen
//--------------------------------------------------

void bootScreen() {

  display.clearDisplay();

  display.setTextSize(2);
  display.setCursor(18, 8);
  display.println("EcoNet");

  display.setTextSize(1);
  display.setCursor(18, 34);
  display.println("Node-001");

  display.setCursor(8, 52);
  display.println("Initializing...");

  display.display();

  delay(2500);

}

//--------------------------------------------------
// Generate Environmental Data
//--------------------------------------------------

void simulateEnvironment() {

  temperature = random(24, 39);

  humidity = random(40, 86);

  // Press BOOT to trigger emergency

  if (digitalRead(BOOT_BUTTON) == LOW) {

    aqi = random(170, 221);

  }
  else {

    // Mostly safe values
    int chance = random(100);

    if (chance < 85)
      aqi = random(25, 90);

    else
      aqi = random(90, 150);

  }

}

//--------------------------------------------------
// Real DHT11 + simulated AQI
//--------------------------------------------------
#if USE_REAL_SENSORS

// Simulated AQI for demonstration only. These values are NOT measured AQI.
// A slow random walk instead of a fresh random number each time: it moves a
// few points per reading, is pulled gently back toward a typical value, and
// stays inside a narrow band, so the chart looks like real air, not static.
#define SIM_AQI_MIN    40
#define SIM_AQI_MAX    75
#define SIM_AQI_TYPICAL 55
#define SIM_AQI_STEP    3     // largest change per reading (every 2 s)

int simulateAqi() {
  static int value = SIM_AQI_TYPICAL;

  int step = random(-SIM_AQI_STEP, SIM_AQI_STEP + 1);   // -3 .. +3
  int pull = (SIM_AQI_TYPICAL - value) / 10;            // nudges back toward 55
  value = constrain(value + step + pull, SIM_AQI_MIN, SIM_AQI_MAX);

  return value;
}

// Returns false when the DHT11 cannot be read.
bool readSensors() {

  float t = dht.readTemperature();
  float h = dht.readHumidity();

  if (isnan(t) || isnan(h)) return false;

  temperature = (int)round(t);
  humidity = (int)round(h);
  aqi = simulateAqi();

  return true;
}

void drawSensorError() {

  display.clearDisplay();
  display.setTextColor(SSD1306_WHITE);
  display.setTextSize(1);
  display.setCursor(0, 0);
  display.println("EcoNet Edge AI");
  display.drawLine(0, 10, 127, 10, WHITE);
  display.setCursor(0, 24);
  display.println("DHT11 not reading");
  display.setCursor(0, 38);
  display.println("Check DATA on GPIO 4");
  display.display();
}

#endif

//--------------------------------------------------
// LEDs
//--------------------------------------------------

void updateLEDs() {

  if (millis() - blinkTimer > 400) {

    blinkTimer = millis();

    blinkState = !blinkState;

  }

  if (status == "SAFE") {

    digitalWrite(GREEN_LED, HIGH);
    digitalWrite(RED_LED, LOW);

  }

  else if (status == "MODERATE") {

    digitalWrite(GREEN_LED, blinkState);
    digitalWrite(RED_LED, LOW);

  }

  else {

    digitalWrite(GREEN_LED, LOW);
    digitalWrite(RED_LED, blinkState);

  }

}

//--------------------------------------------------
// OLED
//--------------------------------------------------

void drawScreen() {

    display.clearDisplay();

    display.setTextColor(SSD1306_WHITE);

    display.setTextSize(1);

    display.setCursor(0,0);
    display.println("EcoNet Edge AI");

    display.drawLine(0,10,127,10,WHITE);

    display.setCursor(0,16);
    display.print("Temp : ");
    display.print(temperature);
    display.print((char)247);
    display.println("C");

    display.setCursor(0,28);
    display.print("Hum  : ");
    display.print(humidity);
    display.println("%");

    display.setCursor(0,40);
    display.print("AQI  : ");
    display.println(aqi);

    display.setCursor(0,54);
    display.print("AI : ");

    if(status=="SAFE")
        display.print("SAFE");

    else if(status=="MODERATE")
        display.print("MODERATE");

    else
        display.print("ALERT");

#if ENABLE_WIFI
    // Q:n = readings waiting to be sent, W = Wi-Fi not connected
    if (bufferCount > 0) {
        display.setCursor(84,54);
        display.print("Q:");
        display.print(bufferCount);
    }
    else if (WiFi.status() != WL_CONNECTED) {
        display.setCursor(110,54);
        display.print("W");
    }
#endif

    meshOverlay();   // "M:n" top-right = neighbours in range

    display.display();
}

//--------------------------------------------------
// Serial Output
//--------------------------------------------------

void printSerial() {

    Serial.println("--------------------------------");

    Serial.print("Temperature : ");
    Serial.print(temperature);
    Serial.println(" C");

    Serial.print("Humidity    : ");
    Serial.print(humidity);
    Serial.println("%");

    Serial.print("AQI         : ");
    Serial.println(aqi);

    Serial.print("AI Prediction : ");
    Serial.println(status);

    Serial.println("--------------------------------");
}

//--------------------------------------------------
// Dashboard output (JSON, one line per reading)
//--------------------------------------------------

// Fields shared by every message: node, optional name and position.
String nodeFields() {

    String f = "\"node\":\"" NODE_ID "\"";

    if (strlen(NODE_NAME) > 0) {
        f += ",\"name\":\"" NODE_NAME "\"";
    }
#if NODE_HAS_LOCATION
    f += ",\"lat\":" + String(NODE_LAT, 5);
    f += ",\"lon\":" + String(NODE_LON, 5);
#endif

    return f;
}

String readingJson() {

    String json = "{" + nodeFields();
    json += ",\"temperature\":" + String(temperature);
    json += ",\"humidity\":" + String(humidity);
    json += ",\"aqi\":" + String(aqi);
    json += ",\"status\":\"" + status + "\"";
    json += ",\"manualAlert\":" + String(manualAlertPending ? "true" : "false");
    if (manualAlertPending) {
        json += ",\"alertMessage\":\"Manual emergency button pressed\"";
    }
    json += ",\"aqiSource\":\"simulated\"";
    json += ",\"model\":\"" MODEL_VER "\"";
    json += ",\"sensors\":\"" SENSORS_LABEL "\"}";

    return json;
}

#if ENABLE_WIFI

uint8_t statusCode(const String& s) {
    if (s == "SAFE") return 0;
    if (s == "MODERATE") return 1;
    return 2;
}

const char* statusName(uint8_t code) {
    if (code == 0) return "SAFE";
    if (code == 1) return "MODERATE";
    return "ALERT";
}

void bufferPush() {

    if (bufferCount == BUFFER_SIZE) {            // full: drop the oldest
        bufferHead = (bufferHead + 1) % BUFFER_SIZE;
        bufferCount--;
    }

    int slot = (bufferHead + bufferCount) % BUFFER_SIZE;
    readingBuffer[slot].temperature = (int16_t)temperature;
    readingBuffer[slot].humidity    = (int16_t)humidity;
    readingBuffer[slot].aqi         = (int16_t)aqi;
    readingBuffer[slot].status      = statusCode(status);
    readingBuffer[slot].manualAlert = manualAlertPending;
    readingBuffer[slot].takenAt     = millis();
    bufferCount++;
}

bool postJson(const String& url, const String& body) {

    HTTPClient http;
    http.setTimeout(1500);
    http.begin(url);
    http.addHeader("Content-Type", "application/json");
    if (strlen(DEVICE_KEY) > 0) {
        http.addHeader("x-api-key", DEVICE_KEY);
    }

    int code = http.POST(body);
    http.end();

    if (code != 200) {
        Serial.print("POST failed: ");
        Serial.println(code);
        return false;
    }
    return true;
}

// Sends buffered readings oldest first, BATCH_SIZE at a time. Each carries its age
// (ageMs), so the server stores it at the time it was really measured.
// Stops at the first failure and keeps the rest for next time.
void flushBuffer() {

    String batchUrl = String(SERVER_URL) + "/batch";

    for (int round = 0; round < 3 && bufferCount > 0; round++) {

        int n = bufferCount < BATCH_SIZE ? bufferCount : BATCH_SIZE;

        String body = "{" + nodeFields();
        body += ",\"model\":\"" MODEL_VER "\"";
        body += ",\"sensors\":\"" SENSORS_LABEL "\"";
        body += ",\"readings\":[";

        unsigned long now = millis();

        for (int i = 0; i < n; i++) {
            BufferedReading& r = readingBuffer[(bufferHead + i) % BUFFER_SIZE];
            if (i > 0) body += ",";
            body += "{\"temperature\":" + String(r.temperature);
            body += ",\"humidity\":" + String(r.humidity);
            body += ",\"aqi\":" + String(r.aqi);
            body += ",\"status\":\"" + String(statusName(r.status)) + "\"";
            body += ",\"manualAlert\":" + String(r.manualAlert ? "true" : "false");
            if (r.manualAlert) {
                body += ",\"alertMessage\":\"Manual emergency button pressed\"";
            }
            body += ",\"aqiSource\":\"simulated\"";
            body += ",\"ageMs\":" + String((unsigned long)(now - r.takenAt)) + "}";
        }
        body += "]}";

        if (!postJson(batchUrl, body)) {
            retryAt = millis() + 10000;
            return;
        }

        bufferHead = (bufferHead + n) % BUFFER_SIZE;
        bufferCount -= n;

        Serial.print("Synced ");
        Serial.print(n);
        Serial.println(" buffered readings");
    }
}

// Reconnects if the link has been down for a while.
void maintainWifi() {

    static unsigned long lastTry = 0;

    if (WiFi.status() == WL_CONNECTED) return;
    if (millis() - lastTry < 15000) return;

    lastTry = millis();
    WiFi.disconnect();
    WiFi.begin(WIFI_SSID, WIFI_PASS);
}

#endif

void sendToDashboard() {

    String json = readingJson();

    Serial.println(json);

    // Offline mode: tell nearby nodes when there is no link to the server, or on ALERT.
    if (!meshLinkUp() || status == "ALERT") meshBroadcast();

#if ENABLE_WIFI
    bool networkUp = WiFi.status() == WL_CONNECTED && millis() >= retryAt;

    if (!networkUp) {
        bufferPush();                       // keep it for later
        return;
    }

    if (bufferCount > 0) {
        flushBuffer();                      // older readings first, to keep the order
    }

    if (bufferCount > 0) {
        bufferPush();                       // some are still waiting: join the queue
    }
    else if (!postJson(SERVER_URL, json)) {
        retryAt = millis() + 10000;
        bufferPush();
    }
#endif
}

//--------------------------------------------------
// External manual alert button
// Wiring: GPIO 27 ---- push button ---- GND
//--------------------------------------------------

bool alertButtonPressed() {
  static bool lastReading = HIGH;
  static bool stableState = HIGH;
  static unsigned long lastDebounceTime = 0;

  bool reading = digitalRead(ALERT_BUTTON);

  if (reading != lastReading) {
    lastDebounceTime = millis();
  }

  if (millis() - lastDebounceTime > 50) {
    if (reading != stableState) {
      stableState = reading;

      // INPUT_PULLUP: LOW means the button is pressed.
      if (stableState == LOW) {
        return true;
      }
    }
  }

  lastReading = reading;
  return false;
}

//--------------------------------------------------
// Setup
//--------------------------------------------------

void setup() {

  Serial.begin(115200);

  pinMode(GREEN_LED, OUTPUT);
  pinMode(RED_LED, OUTPUT);

  pinMode(BOOT_BUTTON, INPUT_PULLUP);
  pinMode(ALERT_BUTTON, INPUT_PULLUP);

  Wire.begin(21,22);

  if(!display.begin(SSD1306_SWITCHCAPVCC, SCREEN_ADDRESS)){

    Serial.println("OLED failed");

    while(true);

  }

  randomSeed(analogRead(34));

#if USE_REAL_SENSORS
  dht.begin();
  // AQI is simulated in this firmware; MQ sensor ADC is not used.
#endif

  bootScreen();

#if ENABLE_WIFI
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASS);   // connects in the background
#endif

  meshBegin();                        // offline mode: listen for / talk to neighbouring nodes

}

//--------------------------------------------------
// Loop
//--------------------------------------------------

void loop() {

  updateLEDs();
  meshPoll();                         // offline mode: handle packets from neighbours

#if ENABLE_WIFI
  maintainWifi();
#endif

  // Poll the button continuously so a quick press is not missed.
  if (alertButtonPressed()) {
    manualAlertPending = true;
    Serial.println("MANUAL ALERT BUTTON PRESSED");
  }

  if (millis() - sensorTimer >= 2000) {

    sensorTimer = millis();

#if USE_REAL_SENSORS
    bool sensorReadOK = readSensors();

    if (!sensorReadOK) {
      Serial.println("DHT11 read failed.");
      // If no manual alert is pending, do not publish invalid sensor data.
      if (!manualAlertPending) {
        status = "SAFE";
        digitalWrite(GREEN_LED, LOW);
        digitalWrite(RED_LED, LOW);
        drawSensorError();
        return;
      }
      // If an alert is pending, continue and send it with the last known values.
    }
#else
    simulateEnvironment();
#endif

    if (manualAlertPending) {
      // Button press forces a high simulated AQI for the alert reading.
      // This is demo data, not a real air-quality measurement.
      aqi = random(200, 301);  // 200-300: very unhealthy to hazardous range
      status = "ALERT";
    } else {
      status = predictRisk(
        temperature,
        humidity,
        aqi
      );
    }

    drawScreen();
    sendToDashboard();

    // This is a one-shot event: the next JSON reading carries manualAlert=true.
    manualAlertPending = false;

#if PRINT_HUMAN_READABLE
    printSerial();
#endif
  }
}

//BACKUP
/*
void edgeInference()
{
    ...
}
*/