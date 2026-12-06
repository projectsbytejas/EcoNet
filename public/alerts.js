// Decides when the dashboard should raise a high-AQI alert. No DOM in here, so it can be tested.
//
// Per node:
//   - raised   : AQI reaches the threshold (once, until it has dropped back down)
//   - remind   : still above the threshold after `remindMs` and not dismissed
//   - cleared  : AQI fell below threshold - hysteresis, so a reading that hovers around
//                the limit does not raise a new alert every few seconds
// A node that is offline never raises or reminds; it keeps its state, so when it comes
// back still high the person is not alerted a second time.

export function createAlertTracker({ threshold = 150, hysteresis = 10, remindMs = 5 * 60 * 1000 } = {}) {
  let limit = threshold;
  const nodes = new Map();   // node id -> { high, dismissed, lastNotify }

  const live = (n) => n && n.online && Number.isFinite(n.aqi);

  return {
    get threshold() { return limit; },

    setThreshold(value) {
      if (Number.isFinite(value) && value > 0) limit = value;
    },

    // Call with the latest reading of every node. Returns what changed.
    update(list, now = Date.now()) {
      const raised = [], remind = [], cleared = [];
      const ids = new Set();

      for (const n of list) {
        ids.add(n.node);
        if (!live(n)) continue;

        let s = nodes.get(n.node);
        if (!s) { s = { high: false, dismissed: false, lastNotify: 0 }; nodes.set(n.node, s); }

        if (!s.high && n.aqi >= limit) {
          s.high = true;
          s.dismissed = false;
          s.lastNotify = now;
          raised.push(n);
        } else if (s.high && n.aqi < limit - hysteresis) {
          s.high = false;
          s.dismissed = false;
          cleared.push(n);
        } else if (s.high && !s.dismissed && now - s.lastNotify >= remindMs) {
          s.lastNotify = now;
          remind.push(n);
        }
      }

      for (const id of [...nodes.keys()]) if (!ids.has(id)) nodes.delete(id);
      return { raised, remind, cleared };
    },

    // Nodes to show in the banner: online, above the limit, not dismissed. Worst first.
    active(list) {
      return list
        .filter((n) => live(n) && nodes.get(n.node)?.high && !nodes.get(n.node).dismissed)
        .sort((a, b) => b.aqi - a.aqi);
    },

    // How many online nodes are above the limit, dismissed or not (for the status line).
    highCount(list) {
      return list.filter((n) => live(n) && nodes.get(n.node)?.high).length;
    },

    // Hide the banner until the node drops below the limit and rises again.
    dismiss(ids) {
      for (const id of ids) {
        const s = nodes.get(id);
        if (s) s.dismissed = true;
      }
    },

    reset() { nodes.clear(); },
  };
}
