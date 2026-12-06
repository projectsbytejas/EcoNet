// The live map. Uses Leaflet + OpenStreetMap tiles when Leaflet loaded (see index.html);
// otherwise falls back to a schematic layout of the sites, so the page still works offline.
//
// Both flavours offer the same small interface:
//   update(nodes, { selected, threshold })   draw the nodes that have a position
//   focus(id)                                bring one node into view
//   fitAll()                                 show every placed node
//   place(on)                                next map click chooses a position (Leaflet only)
//   kind, canPlace

const STATUS_COLOR = { SAFE: "#10B981", MODERATE: "#F59E0B", ALERT: "#EF4444" };
const OFFLINE_COLOR = "#94A3B8";

const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const hasPosition = (n) => Number.isFinite(n.lat) && Number.isFinite(n.lon);
const nameOf = (n) => n.name || n.node;
const isHot = (n, threshold) => Boolean(n.online) && Number.isFinite(threshold) && n.aqi >= threshold;

export const LOCATION_TEXT = {
  device: "position set in the firmware",
  manual: "pinned by you",
  browser: "approximate, from this computer",
};

export function describeLocation(n) {
  if (!n || !hasPosition(n)) return "";
  const text = LOCATION_TEXT[n.locSource] || "position known";
  return n.locSource === "browser" && n.locAccuracy ? `${text}, within about ${n.locAccuracy} m` : text;
}

function popupHtml(n) {
  const state = n.online ? n.status.charAt(0) + n.status.slice(1).toLowerCase() : "Offline";
  const where = describeLocation(n);
  return `<strong>${esc(nameOf(n))}</strong><br>` +
    `${esc(state)} · AQI ${Number.isFinite(n.aqi) ? Math.round(n.aqi) : "—"}<br>` +
    `${Number.isFinite(n.temperature) ? Math.round(n.temperature) : "—"} °C · ${Number.isFinite(n.humidity) ? Math.round(n.humidity) : "—"} % humidity` +
    (where ? `<br><span class="map-where">${esc(where)}</span>` : "");
}

export function createMap(options) {
  return window.L ? leafletMap(window.L, options) : schematicMap(options);
}

// ---------------------------------------------------------------- Leaflet

function leafletMap(L, { el, onSelect, onPlace }) {
  const map = L.map(el, { worldCopyJump: true }).setView([20, 10], 2);
  L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors',
  }).addTo(map);

  new ResizeObserver(() => map.invalidateSize()).observe(el);

  const markers = new Map();   // node id -> L.marker
  const circles = new Map();   // node id -> L.circle (accuracy of a browser location)
  const looks = new Map();     // node id -> what the marker currently looks like
  const popups = new Map();    // node id -> popup html
  let positions = [];          // placed nodes from the last update
  let placing = false;
  let placedIds = "";

  const icon = (n, hot, selected) => L.divIcon({
    className: "pin-wrap",
    html: `<span class="pin${n.online ? "" : " pin-offline"}${hot ? " pin-hot" : ""}${selected ? " pin-selected" : ""}" style="--pin:${n.online ? STATUS_COLOR[n.status] || OFFLINE_COLOR : OFFLINE_COLOR}"></span>`,
    iconSize: [28, 28],
    iconAnchor: [14, 14],
    popupAnchor: [0, -14],
    tooltipAnchor: [16, 0],
  });

  const label = (n) => `${nameOf(n)} · ${n.online ? `AQI ${Number.isFinite(n.aqi) ? Math.round(n.aqi) : "—"}` : "offline"}`;

  function fitAll() {
    if (!positions.length) return;
    if (positions.length === 1) {
      map.setView([positions[0].lat, positions[0].lon], 15);
    } else {
      map.fitBounds(L.latLngBounds(positions.map((n) => [n.lat, n.lon])), { padding: [48, 48], maxZoom: 16 });
    }
  }

  function setPlacing(on) {
    placing = Boolean(on);
    el.classList.toggle("is-placing", placing);
  }

  map.on("click", (e) => {
    if (!placing) return;
    setPlacing(false);
    onPlace(e.latlng.lat, e.latlng.lng);
  });

  return {
    kind: "leaflet",
    canPlace: true,
    get placing() { return placing; },

    update(nodes, { selected, threshold } = {}) {
      positions = nodes.filter(hasPosition);

      for (const id of [...markers.keys()]) {
        if (positions.some((n) => n.node === id)) continue;
        map.removeLayer(markers.get(id));
        markers.delete(id); looks.delete(id); popups.delete(id);
        if (circles.has(id)) { map.removeLayer(circles.get(id)); circles.delete(id); }
      }

      for (const n of positions) {
        const hot = isHot(n, threshold);
        const look = [n.status, n.online, hot, n.node === selected].join("|");
        let marker = markers.get(n.node);

        if (!marker) {
          marker = L.marker([n.lat, n.lon], { icon: icon(n, hot, n.node === selected), title: nameOf(n), riseOnHover: true });
          marker.addTo(map);
          marker.bindTooltip(label(n), { direction: "right", permanent: true, className: "pin-label" });
          marker.bindPopup(popupHtml(n));
          marker.on("click", () => onSelect(n.node));
          markers.set(n.node, marker);
          looks.set(n.node, look);
          popups.set(n.node, popupHtml(n));
        } else {
          const at = marker.getLatLng();
          if (at.lat !== n.lat || at.lng !== n.lon) marker.setLatLng([n.lat, n.lon]);
          if (looks.get(n.node) !== look) { marker.setIcon(icon(n, hot, n.node === selected)); looks.set(n.node, look); }
          marker.setTooltipContent(label(n));
          const html = popupHtml(n);
          if (popups.get(n.node) !== html) { marker.setPopupContent(html); popups.set(n.node, html); }
        }

        // A browser location is only approximate: show how approximate.
        const radius = n.locSource === "browser" && n.locAccuracy ? Math.max(n.locAccuracy, 25) : 0;
        const circle = circles.get(n.node);
        if (radius) {
          const color = n.online ? STATUS_COLOR[n.status] || OFFLINE_COLOR : OFFLINE_COLOR;
          if (circle) { circle.setLatLng([n.lat, n.lon]); circle.setRadius(radius); circle.setStyle({ color, fillColor: color }); }
          else circles.set(n.node, L.circle([n.lat, n.lon], { radius, color, fillColor: color, weight: 1, fillOpacity: 0.14, interactive: false }).addTo(map));
        } else if (circle) {
          map.removeLayer(circle);
          circles.delete(n.node);
        }
      }

      // Frame the nodes the first time, and again when the set of placed nodes changes.
      const ids = positions.map((n) => n.node).sort().join(",");
      if (ids !== placedIds) { placedIds = ids; fitAll(); }
    },

    focus(id) {
      const n = positions.find((p) => p.node === id);
      if (!n) return;
      map.setView([n.lat, n.lon], Math.max(map.getZoom(), 15));
      markers.get(id)?.openPopup();
    },

    fitAll,
    place: setPlacing,
  };
}

// ---------------------------------------------------------------- Fallback

// Relative layout of the sites (latitude/longitude scaled to fit). Not a street map.
function schematicMap({ el, svg, onSelect }) {
  el.hidden = true;
  svg.hidden = false;

  svg.addEventListener("click", (e) => {
    const g = e.target.closest("[data-node]");
    if (g) onSelect(g.dataset.node);
  });

  return {
    kind: "schematic",
    canPlace: false,
    placing: false,

    update(nodes, { selected, threshold } = {}) {
      const placed = nodes.filter(hasPosition);
      svg.toggleAttribute("hidden", placed.length === 0);   // SVG elements have no .hidden property
      if (!placed.length) return;

      const W = 400, H = 240, pad = 44;
      const lats = placed.map((n) => n.lat), lons = placed.map((n) => n.lon);
      const [minLat, maxLat] = [Math.min(...lats), Math.max(...lats)];
      const [minLon, maxLon] = [Math.min(...lons), Math.max(...lons)];
      const sx = (lon) => (maxLon === minLon ? W / 2 : pad + ((lon - minLon) / (maxLon - minLon)) * (W - 2 * pad));
      const sy = (lat) => (maxLat === minLat ? H / 2 : H - pad - ((lat - minLat) / (maxLat - minLat)) * (H - 2 * pad));

      svg.innerHTML = '<rect x="0.5" y="0.5" width="399" height="239" rx="12" class="map-bg"/>' +
        placed.map((n) => {
          const x = sx(n.lon), y = sy(n.lat);
          const color = n.online ? STATUS_COLOR[n.status] : OFFLINE_COLOR;
          const anchor = x > W - 90 ? "end" : "start";
          const dx = anchor === "end" ? -14 : 14;
          const pulse = isHot(n, threshold) || (n.online && n.status === "ALERT")
            ? `<circle cx="${x}" cy="${y}" r="9" fill="${color}" class="map-pulse"/>` : "";
          return `<g class="map-node" data-node="${esc(n.node)}" tabindex="0">
            <title>${esc(nameOf(n))}: ${esc(n.status)}, AQI ${Number.isFinite(n.aqi) ? Math.round(n.aqi) : "—"}</title>
            ${pulse}
            <circle cx="${x}" cy="${y}" r="9" fill="${color}" stroke="#FFFFFF" stroke-width="3"${n.node === selected ? ' class="map-selected"' : ""}/>
            <text x="${x + dx}" y="${y + 4}" text-anchor="${anchor}" class="map-label">${esc(nameOf(n))}</text>
          </g>`;
        }).join("");
    },

    focus() {},
    fitAll() {},
    place() {},
  };
}
