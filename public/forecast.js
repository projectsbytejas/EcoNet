// Short-term trend for one metric: a straight-line fit over the last few minutes.
// Deliberately simple and honest: it says "no clear trend" when the fit is weak
// (random or simulated data), instead of guessing.

const DEFAULTS = {
  windowMs: 10 * 60 * 1000,   // only look at the last 10 minutes
  minPoints: 8,
  minSpanMin: 0.5,            // readings must cover at least 30 s, or a burst looks like a trend
  minR2: 0.5,                 // below this the line explains too little to trust
  horizonMin: 10,
  steadyPerMin: 0.2,          // slope smaller than this counts as steady
  thresholds: [100, 150],     // AQI bands worth warning about
  maxWarnMin: 30,             // do not warn about crossings further away than this
};

// points: [{ t: ms, v: number }] oldest first
export function forecast(points, options = {}) {
  const o = { ...DEFAULTS, ...options };
  if (!points.length) return { ok: false, reason: "no-data" };

  const end = points[points.length - 1].t;
  const recent = points.filter((p) => end - p.t <= o.windowMs);
  if (recent.length < o.minPoints) return { ok: false, reason: "not-enough-data", n: recent.length };
  if ((end - recent[0].t) / 60000 < o.minSpanMin) return { ok: false, reason: "not-enough-data", n: recent.length };

  // x = minutes before the latest reading (negative), so x = 0 is "now"
  const xs = recent.map((p) => (p.t - end) / 60000);
  const ys = recent.map((p) => p.v);
  const n = xs.length;
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;

  let sxx = 0, sxy = 0, syy = 0;
  for (let i = 0; i < n; i++) {
    sxx += (xs[i] - mx) ** 2;
    sxy += (xs[i] - mx) * (ys[i] - my);
    syy += (ys[i] - my) ** 2;
  }
  if (sxx === 0) return { ok: false, reason: "not-enough-data", n };

  const slope = sxy / sxx;                         // units per minute
  const intercept = my - slope * mx;               // fitted value now
  const r2 = syy === 0 ? 1 : (sxy * sxy) / (sxx * syy);
  const reliable = r2 >= o.minR2;
  const direction = Math.abs(slope) < o.steadyPerMin ? "steady" : slope > 0 ? "rising" : "falling";

  const crossings = [];
  if (reliable && slope > 0) {
    for (const threshold of o.thresholds) {
      if (intercept >= threshold) continue;        // already past it
      const minutes = (threshold - intercept) / slope;
      if (minutes <= o.maxWarnMin) crossings.push({ threshold, minutes });
    }
  }

  return {
    ok: true, n, slope, r2, reliable, direction,
    now: intercept,
    projected: intercept + slope * o.horizonMin,
    horizonMin: o.horizonMin,
    crossings,
  };
}

export function describeForecast(f, unit = "") {
  if (!f.ok) return f.reason === "no-data" ? "—" : "Collecting data for a trend…";
  if (!f.reliable) return "No clear trend (readings are scattered).";
  if (f.direction === "steady") return "Steady over the last few minutes.";
  const rate = Math.abs(f.slope).toFixed(1);
  const head = `${f.direction === "rising" ? "Rising" : "Falling"} about ${rate}${unit ? " " + unit : ""} per minute.`;
  if (f.crossings.length) {
    const c = f.crossings[0];
    return `${head} May pass ${c.threshold} in about ${Math.max(1, Math.round(c.minutes))} min.`;
  }
  return `${head} About ${Math.round(f.projected)} in ${f.horizonMin} min.`;
}
