/** Risk level presentation helpers (scores 1..5 mirror the backend). */

export const RISK_LEVELS = [
  { score: 1, name: "Low", color: "#2e9e5b" },
  { score: 2, name: "Moderate", color: "#d9b81c" },
  { score: 3, name: "High", color: "#e67e22" },
  { score: 4, name: "Severe", color: "#d43d2a" },
  { score: 5, name: "No Travel", color: "#7b1fa2" },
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
