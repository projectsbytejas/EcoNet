// EcoNet offline mode: nodes talk to each other directly over ESP-NOW,
// with no router, no internet and no server.
//
// What it does
//   - While Wi-Fi/the server is down (or whenever this node is in ALERT) the node
//     broadcasts its reading to every EcoNet node in radio range.
//   - Nodes that hear it remember the neighbour, show it on the OLED, and relay
//     MODERATE/ALERT packets onward (flood with a hop limit), so an alert can
//     travel a few hops.
//   - A node that DOES have internet acts as a gateway and forwards what it hears
//     to the EcoNet server, tagged with the original node id.
//
// UNTESTED ON HARDWARE. Written for the ESP32 Arduino core 2.x and 3.x.
// Range is roughly 50-200 m line of sight; ESP-NOW broadcasts are unencrypted
// and unacknowledged, so a packet can be lost.
//
// Hook-up (4 one-line additions to EcoNet2.ino, see the comments at the bottom).

#pragma once
#include <WiFi.h>
#include <esp_now.h>
#if ENABLE_WIFI
#include <HTTPClient.h>
#endif

#define MESH_MAGIC      0xEC     // first byte of every EcoNet packet
#define MESH_TTL        3        // hops an alert may travel
#define MESH_MAX_PEERS  16       // neighbours remembered
#define MESH_HEARD_MS   30000    // a neighbour is "in range" if heard in the last 30 s
#define MESH_RX_QUEUE   6

struct __attribute__((packed)) MeshPacket {
  uint8_t  magic;
  char     node[12];        // origin node id, e.g. "Node001"
  uint16_t seq;             // per-origin counter, used to drop duplicates
  uint8_t  ttl;             // hops left
  uint8_t  status;          // 0 SAFE, 1 MODERATE, 2 ALERT
  int16_t  temperature;
  int16_t  humidity;
  int16_t  aqi;
  uint8_t  manualAlert;
};

struct MeshNeighbour {
  char          node[12];
  uint16_t      seq;
  uint8_t       status;
  int16_t       aqi;
  unsigned long heardAt;    // 0 = empty slot
};

static const uint8_t MESH_BROADCAST[6] = {0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF};

MeshNeighbour meshNeighbours[MESH_MAX_PEERS];
MeshPacket    meshRx[MESH_RX_QUEUE];          // filled by the radio callback, drained in loop()
volatile uint8_t meshRxHead = 0, meshRxTail = 0;
uint16_t      meshSeq = 0;

//--------------------------------------------------
// Helpers
//--------------------------------------------------

static uint8_t meshStatusCode(const String& s) {
  if (s == "SAFE") return 0;
  if (s == "MODERATE") return 1;
  return 2;
}

static const char* meshStatusName(uint8_t c) {
  return c == 0 ? "SAFE" : c == 1 ? "MODERATE" : "ALERT";
}

// True when this node can reach the EcoNet server right now.
static bool meshLinkUp() {
#if ENABLE_WIFI
  return WiFi.status() == WL_CONNECTED && millis() >= retryAt;
#else
  return false;
#endif
}

//--------------------------------------------------
// Receive (runs in the Wi-Fi task: copy and return, no printing, no delays)
//--------------------------------------------------

static void meshHandle(const uint8_t* data, int len) {
  if (len != (int)sizeof(MeshPacket) || data[0] != MESH_MAGIC) return;
  uint8_t next = (meshRxHead + 1) % MESH_RX_QUEUE;
  if (next == meshRxTail) return;                       // queue full: drop
  memcpy(&meshRx[meshRxHead], data, sizeof(MeshPacket));
  meshRxHead = next;
}

#if ESP_ARDUINO_VERSION_MAJOR >= 3
void meshOnReceive(const esp_now_recv_info_t*, const uint8_t* data, int len) { meshHandle(data, len); }
#else
void meshOnReceive(const uint8_t*, const uint8_t* data, int len) { meshHandle(data, len); }
#endif

//--------------------------------------------------
// Setup
//--------------------------------------------------

void meshBegin() {
  WiFi.mode(WIFI_STA);

  if (esp_now_init() != ESP_OK) {
    Serial.println("ESP-NOW init failed, offline mode off");
    return;
  }
  esp_now_register_recv_cb(meshOnReceive);

  esp_now_peer_info_t peer = {};
  memcpy(peer.peer_addr, MESH_BROADCAST, 6);
  peer.channel = 0;          // 0 = the channel the radio is already on
  peer.encrypt = false;      // broadcast cannot be encrypted
  esp_now_add_peer(&peer);

  Serial.println("Offline mode ready (ESP-NOW)");
}

//--------------------------------------------------
// Send this node's reading to everyone in range
//--------------------------------------------------

static void meshSend(const MeshPacket& p) {
  esp_now_send(MESH_BROADCAST, (const uint8_t*)&p, sizeof(p));
}

void meshBroadcast() {
  MeshPacket p = {};
  p.magic = MESH_MAGIC;
  strncpy(p.node, NODE_ID, sizeof(p.node) - 1);
  p.seq         = ++meshSeq;
  p.ttl         = MESH_TTL;
  p.status      = meshStatusCode(status);
  p.temperature = temperature;
  p.humidity    = humidity;
  p.aqi         = aqi;
  p.manualAlert = manualAlertPending ? 1 : 0;
  meshSend(p);
}

//--------------------------------------------------
// Neighbour table
//--------------------------------------------------

// Records the packet. Returns true if we had already seen this exact (node, seq).
static bool meshSeenBefore(const MeshPacket& p) {
  MeshNeighbour* slot = nullptr;
  MeshNeighbour* oldest = &meshNeighbours[0];

  for (auto& n : meshNeighbours) {
    if (n.heardAt && strncmp(n.node, p.node, sizeof(n.node)) == 0) {
      if (n.seq == p.seq) return true;
      slot = &n;
      break;
    }
    if (!n.heardAt && !slot) slot = &n;
    if (n.heardAt < oldest->heardAt) oldest = &n;
  }
  if (!slot) slot = oldest;                              // table full: reuse the stalest entry

  strncpy(slot->node, p.node, sizeof(slot->node));
  slot->seq     = p.seq;
  slot->status  = p.status;
  slot->aqi     = p.aqi;
  slot->heardAt = millis();
  return false;
}

// How many neighbours were heard recently; anyAlert = at least one of them is in ALERT.
int meshNeighbourCount(bool* anyAlert = nullptr) {
  int count = 0;
  if (anyAlert) *anyAlert = false;
  for (auto& n : meshNeighbours) {
    if (!n.heardAt || millis() - n.heardAt > MESH_HEARD_MS) continue;
    count++;
    if (anyAlert && n.status == 2) *anyAlert = true;
  }
  return count;
}

//--------------------------------------------------
// Gateway: a node with internet passes neighbours' readings to the server
//--------------------------------------------------

static void meshForward(const MeshPacket& p) {
#if ENABLE_WIFI
  if (WiFi.status() != WL_CONNECTED) return;

  // HTTP blocks for up to 1.5 s, so SAFE readings are forwarded at most every 2 s.
  static unsigned long lastForward = 0;
  if (p.status == 0 && millis() - lastForward < 2000) return;
  lastForward = millis();

  String body = "{\"node\":\"" + String(p.node) + "\"";
  body += ",\"temperature\":" + String(p.temperature);
  body += ",\"humidity\":" + String(p.humidity);
  body += ",\"aqi\":" + String(p.aqi);
  body += ",\"status\":\"" + String(meshStatusName(p.status)) + "\"";
  body += ",\"manualAlert\":" + String(p.manualAlert ? "true" : "false");
  body += ",\"relayedBy\":\"" NODE_ID "\"";
  body += ",\"sensors\":\"" SENSORS_LABEL "\"}";

  HTTPClient http;
  http.setTimeout(1500);
  http.begin(SERVER_URL);
  http.addHeader("Content-Type", "application/json");
  if (strlen(DEVICE_KEY) > 0) http.addHeader("x-api-key", DEVICE_KEY);
  http.POST(body);
  http.end();
#endif
}

//--------------------------------------------------
// Call every loop(): handle what the radio received
//--------------------------------------------------

void meshPoll() {
  while (meshRxTail != meshRxHead) {
    MeshPacket p = meshRx[meshRxTail];
    meshRxTail = (meshRxTail + 1) % MESH_RX_QUEUE;

    p.node[sizeof(p.node) - 1] = 0;
    if (strcmp(p.node, NODE_ID) == 0) continue;          // our own packet coming back via a relay
    if (meshSeenBefore(p)) continue;                     // already handled

    Serial.print("MESH rx ");
    Serial.print(p.node);
    Serial.print(" ");
    Serial.print(meshStatusName(p.status));
    Serial.print(" AQI ");
    Serial.println(p.aqi);

    // Relay only MODERATE/ALERT. SAFE readings stay one hop, which keeps the air quiet.
    if (p.ttl > 0 && p.status > 0) {
      p.ttl--;
      delay(random(5, 30));                              // spread relays out so they do not collide
      meshSend(p);
    }

    meshForward(p);
  }
}

//--------------------------------------------------
// OLED: "M:3" top-right = 3 neighbours in range; inverted when one of them is in ALERT
//--------------------------------------------------

void meshOverlay() {
  bool alert = false;
  int count = meshNeighbourCount(&alert);

  if (alert) {
    display.fillRect(94, 0, 30, 9, SSD1306_WHITE);
    display.setTextColor(SSD1306_BLACK);
  }
  display.setCursor(96, 0);
  display.print("M:");
  display.print(count);
  display.setTextColor(SSD1306_WHITE);
}

// ---------------------------------------------------------------------------
// Hook-up in EcoNet2.ino (everything else stays as it is):
//
//  1. After the "Variables" block, before bootScreen():
//         #include "offline_mode.h"
//  2. In setup(), after the #if ENABLE_WIFI ... #endif block:
//         meshBegin();
//  3. In loop(), next to updateLEDs():
//         meshPoll();
//  4. In sendToDashboard(), right after Serial.println(json):
//         if (!meshLinkUp() || status == "ALERT") meshBroadcast();
//     and in drawScreen(), just before display.display():
//         meshOverlay();
// ---------------------------------------------------------------------------
