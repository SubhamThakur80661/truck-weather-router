/** Risk level presentation helpers (scores 1..5 mirror the backend). */

export const RISK_LEVELS = [
  { score: 1, name: "Low", color: "#2e9e5b", wind: "< 25 mph", rain: "< 0.10″/h", snow: "< 0.5″/h" },
  { score: 2, name: "Moderate", color: "#d9b81c", wind: "25–34 mph", rain: "0.10–0.25″/h", snow: "0.5–1.0″/h" },
  { score: 3, name: "High", color: "#e67e22", wind: "35–44 mph", rain: "0.25–0.50″/h", snow: "1.0–2.0″/h" },
  { score: 4, name: "Severe", color: "#d43d2a", wind: "45–54 mph", rain: "0.50–1.00″/h", snow: "2.0–3.0″/h" },
  { score: 5, name: "No Travel", color: "#7b1fa2", wind: "≥ 55 mph", rain: "> 1.00″/h", snow: "> 3.0″/h" },
];

export function riskColor(score) {
  return RISK_LEVELS.find((level) => level.score === score)?.color || "#888";
}

export function riskName(score) {
  return RISK_LEVELS.find((level) => level.score === score)?.name || "Unknown";
}

/** Heatmap intensity for a risk score (0..1), emphasising high risk. */
export function heatIntensity(score) {
  return { 1: 0.25, 2: 0.45, 3: 0.65, 4: 0.85, 5: 1.0 }[score] ?? 0.25;
}

/**
 * Weather + risk for a checkpoint at the slider hour. In ETA mode
 * (sliderHour === null) returns the ETA-sampled values. Falls back to ETA
 * values if an older payload lacks hourly_weather.
 */
export function checkpointAt(cp, sliderHour) {
  if (sliderHour === null) {
    return {
      wind_mph: cp.wind_mph,
      rain_in_hr: cp.rain_in_hr,
      snow_in_hr: cp.snow_in_hr,
      score: cp.risk_score,
    };
  }
  const weather = cp.hourly_weather?.[sliderHour];
  return {
    wind_mph: weather?.wind_mph ?? cp.wind_mph,
    rain_in_hr: weather?.rain_in_hr ?? cp.rain_in_hr,
    snow_in_hr: weather?.snow_in_hr ?? cp.snow_in_hr,
    score: cp.hourly_risk_scores[sliderHour] ?? cp.risk_score,
  };
}

/**
 * Recompute a route summary at the slider hour, mirroring the backend's
 * segment model (segment i inherits checkpoint i's risk; severe = score
 * >= 4 miles, high = score == 3 miles, avg is distance-weighted). In ETA
 * mode returns the server summary unchanged.
 */
export function summaryAt(route, sliderHour) {
  if (sliderHour === null) return route.summary;
  const cps = route.checkpoints;
  let severe = 0;
  let high = 0;
  let weighted = 0;
  let total = 0;
  for (let i = 0; i + 1 < cps.length; i += 1) {
    const segment = Math.max(cps[i + 1].distance_miles - cps[i].distance_miles, 0);
    const score = cps[i].hourly_risk_scores[sliderHour] ?? cps[i].risk_score;
    total += segment;
    weighted += score * segment;
    if (score >= 4) severe += segment;
    else if (score === 3) high += segment;
  }
  const maxScore = Math.max(
    ...cps.map((cp) => cp.hourly_risk_scores[sliderHour] ?? cp.risk_score),
    1
  );
  return {
    ...route.summary,
    severe_miles: Math.round(severe * 10) / 10,
    high_miles: Math.round(high * 10) / 10,
    avg_risk: total ? Math.round((weighted / total) * 100) / 100 : 1,
    max_risk_score: maxScore,
    max_risk_level: riskName(maxScore),
  };
}

export const HEAT_GRADIENT = {
  0.2: "#2e9e5b",
  0.45: "#d9b81c",
  0.65: "#e67e22",
  0.85: "#d43d2a",
  1.0: "#7b1fa2",
};

export function formatDuration(totalSeconds) {
  // Round once to whole minutes (same rule as the backend's
  // recommendation text) so card and explanation always agree.
  const totalMinutes = Math.round(totalSeconds / 60);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return `${hours}h ${String(minutes).padStart(2, "0")}m`;
}

export function formatEta(iso) {
  const date = new Date(iso);
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

/**
 * Plain-language one-liner for a route card, derived only from its summary
 * figures. Driver-simple: what the weather does to this trip, in words.
 */
export function routeVerdict(s) {
  if (s.severe_miles > 0) {
    return `${s.severe_miles.toFixed(1)} miles of severe weather — expect delays or a stop.`;
  }
  if (s.high_miles > 0) {
    return `${s.high_miles.toFixed(1)} miles of high-risk weather — drive with care there.`;
  }
  if (s.max_risk_score >= 2) {
    return "No high-risk weather; some moderate stretches.";
  }
  return "Clear of bad weather the whole way.";
}

/**
 * Full recommendation explanation, computed from every route's ETA summary
 * so the card can defend the pick — including when the winner is longer
 * but faster. Mirrors the backend's preference order: fewest severe miles,
 * then fewest high miles, then lowest average risk, then shortest time.
 * Returns null when there is nothing to explain (single route).
 */
export function explainRecommendation(routes) {
  const winner = routes.find((r) => r.recommended);
  if (!winner || routes.length < 2) return null;
  const others = routes.filter((r) => r.id !== winner.id);
  const w = winner.summary;
  const parts = [];

  const minSevere = Math.min(...others.map((r) => r.summary.severe_miles));
  const minHigh = Math.min(...others.map((r) => r.summary.high_miles));
  const minAvg = Math.min(...others.map((r) => r.summary.avg_risk));
  const minTime = Math.min(...others.map((r) => r.summary.duration_seconds));
  const minDist = Math.min(...others.map((r) => r.summary.distance_miles));

  if (w.severe_miles < minSevere) {
    parts.push(
      `Safest first: ${w.severe_miles.toFixed(1)} severe-weather miles vs ${minSevere.toFixed(1)} on the next-safest route.`
    );
  } else if (w.high_miles < minHigh) {
    parts.push(
      `Same severe-weather miles as the alternatives, but fewer high-risk miles (${w.high_miles.toFixed(1)} vs ${minHigh.toFixed(1)}).`
    );
  } else if (w.avg_risk < minAvg) {
    parts.push(
      `Same severe/high-risk miles, but the lowest average risk (${w.avg_risk.toFixed(2)} of 5 vs ${minAvg.toFixed(2)}).`
    );
  } else {
    parts.push("Weather risk is equal on every route, so the tie-break is travel time.");
  }

  if (w.duration_seconds <= minTime) {
    parts.push(`It is also the fastest drive (${formatDuration(w.duration_seconds)}).`);
  } else {
    parts.push(
      `It takes ${formatDuration(w.duration_seconds - minTime)} longer than the fastest route — the safer weather is worth it.`
    );
  }

  if (w.distance_miles > minDist) {
    parts.push(
      `It runs ${(w.distance_miles - minDist).toFixed(1)} miles longer than the shortest route; distance alone does not decide — risk and time do.`
    );
  }
  return parts.join(" ");
}

/** Worst checkpoint of a route at the slider hour (highest score, then wind). */
export function worstCheckpoint(route, sliderHour) {
  let worst = null;
  route.checkpoints.forEach((cp) => {
    const at = checkpointAt(cp, sliderHour);
    if (
      !worst ||
      at.score > worst.at.score ||
      (at.score === worst.at.score && at.wind_mph > worst.at.wind_mph)
    ) {
      worst = { cp, at };
    }
  });
  return worst;
}
