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
  // Unknown (0) barely registers: missing data must not glow like weather.
  return { 0: 0.05, 1: 0.25, 2: 0.45, 3: 0.65, 4: 0.85, 5: 1.0 }[score] ?? 0.25;
}

/**
 * Index into a checkpoint's hourly arrays for its ETA: the backend samples
 * weather at the nearest forecast hour, and hourly index h is the forecast
 * at departure + h hours.
 */
export function etaHourIndex(cp, departureIso) {
  if (!departureIso) return 0;
  const hours = (Date.parse(cp.eta_iso) - Date.parse(departureIso)) / 3600000;
  return Math.min(48, Math.max(0, Math.round(hours)));
}

/** ETA shifted by an applied departure offset, for display. */
export function shiftedEtaIso(cp, departureOffset = 0) {
  if (!departureOffset) return cp.eta_iso;
  return new Date(Date.parse(cp.eta_iso) + departureOffset * 3600000).toISOString();
}

/**
 * Weather + risk for a checkpoint in the current view. ETA mode
 * (sliderHour === null) reads the weather at the truck's ETA; slider mode
 * reads the forecast at (applied) departure + sliderHour. An applied
 * departure offset shifts every ETA — and therefore every weather lookup —
 * by that many hours, using the hourly forecast already in the payload.
 * Missing forecast components come back null with score 0 (Unknown).
 */
export function checkpointAt(cp, sliderHour, departureOffset = 0, departureIso = null) {
  if (sliderHour === null && departureOffset === 0) {
    return {
      wind_mph: cp.wind_mph,
      rain_in_hr: cp.rain_in_hr,
      snow_in_hr: cp.snow_in_hr,
      score: cp.risk_score,
    };
  }
  const baseIndex = sliderHour === null ? etaHourIndex(cp, departureIso) : sliderHour;
  const index = Math.min(48, Math.max(0, baseIndex + departureOffset));
  const weather = cp.hourly_weather?.[index];
  return {
    wind_mph: weather ? weather.wind_mph : cp.wind_mph,
    rain_in_hr: weather ? weather.rain_in_hr : cp.rain_in_hr,
    snow_in_hr: weather ? weather.snow_in_hr : cp.snow_in_hr,
    score: cp.hourly_risk_scores[index] ?? cp.risk_score,
  };
}

/**
 * Recompute a route summary for the current view, mirroring the backend's
 * segment model (segment i inherits checkpoint i's risk; severe = score
 * >= 4 miles, high = score == 3 miles). Unknown segments (score 0) are
 * excluded from the displayed average and reported as unknown_miles;
 * ranking_avg_risk counts them as High so missing data never looks safe.
 * elevated_pct is the share of route miles at Moderate or worse.
 */
export function summaryAt(route, sliderHour, departureOffset = 0, departureIso = null) {
  if (sliderHour === null && departureOffset === 0) {
    return { elevated_pct: elevatedPct(route, sliderHour, departureOffset, departureIso), ...route.summary };
  }
  const cps = route.checkpoints;
  let severe = 0;
  let high = 0;
  let unknown = 0;
  let elevated = 0;
  let weighted = 0;
  let known = 0;
  let total = 0;
  for (let i = 0; i + 1 < cps.length; i += 1) {
    const segment = Math.max(cps[i + 1].distance_miles - cps[i].distance_miles, 0);
    const score = checkpointAt(cps[i], sliderHour, departureOffset, departureIso).score;
    total += segment;
    if (score === 0) {
      unknown += segment;
      continue;
    }
    known += segment;
    weighted += score * segment;
    if (score >= 2) elevated += segment;
    if (score >= 4) severe += segment;
    else if (score === 3) high += segment;
  }
  const knownScores = cps
    .map((cp) => checkpointAt(cp, sliderHour, departureOffset, departureIso).score)
    .filter((score) => score > 0);
  const maxScore = knownScores.length ? Math.max(...knownScores) : 0;
  return {
    ...route.summary,
    severe_miles: Math.round(severe * 10) / 10,
    high_miles: Math.round(high * 10) / 10,
    unknown_miles: Math.round(unknown * 10) / 10,
    elevated_pct: total ? Math.round((elevated / total) * 1000) / 10 : 0,
    avg_risk: known ? Math.round((weighted / known) * 100) / 100 : 0,
    ranking_avg_risk: total ? Math.round(((weighted + 3 * unknown) / total) * 100) / 100 : 3,
    max_risk_score: maxScore,
    max_risk_level: riskName(maxScore),
  };
}

/** Share of route miles at Moderate risk or worse, in the current view. */
export function elevatedPct(route, sliderHour, departureOffset = 0, departureIso = null) {
  const cps = route.checkpoints;
  let elevated = 0;
  let total = 0;
  for (let i = 0; i + 1 < cps.length; i += 1) {
    const segment = Math.max(cps[i + 1].distance_miles - cps[i].distance_miles, 0);
    const score = checkpointAt(cps[i], sliderHour, departureOffset, departureIso).score;
    total += segment;
    if (score >= 2) elevated += segment;
  }
  return total ? Math.round((elevated / total) * 1000) / 10 : 0;
}

/** Lexicographic route ranking key (assignment order), for summaries. */
export function rankingKey(summary) {
  return [
    summary.severe_miles,
    summary.high_miles,
    summary.ranking_avg_risk ?? summary.avg_risk,
    summary.duration_seconds,
  ];
}

function compareKeys(a, b) {
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

/**
 * Departure-time optimizer (frontend-only): for each candidate offset,
 * re-evaluate the SAME routes with every checkpoint ETA shifted by that
 * many hours, using the hourly forecast already in the payload. An offset
 * is only offered when every shifted ETA stays inside the 48h forecast
 * window. Departures rank by the assignment order applied to their best
 * route: fewest severe miles, fewest high miles, lowest average risk,
 * then earliest arrival.
 */
export function departureOptions(routes, departureIso, offsets = [0, 3, 6, 12, 24]) {
  if (!routes.length || !departureIso) return { rows: [], safest: null };
  const departureMs = Date.parse(departureIso);
  const rows = [];
  for (const offset of offsets) {
    const feasible = routes.every((route) =>
      route.checkpoints.every((cp) => etaHourIndex(cp, departureIso) + offset <= 48)
    );
    if (!feasible) continue;
    const evaluated = routes.map((route) => ({
      route,
      summary: summaryAt(route, null, offset, departureIso),
    }));
    evaluated.sort((a, b) => compareKeys(rankingKey(a.summary), rankingKey(b.summary)));
    const best = evaluated[0];
    const arrivalMs = departureMs + offset * 3600000 + best.summary.duration_seconds * 1000;
    rows.push({
      offset,
      bestRouteId: best.route.id,
      severe_miles: best.summary.severe_miles,
      high_miles: best.summary.high_miles,
      avg_risk: best.summary.avg_risk,
      ranking_avg_risk: best.summary.ranking_avg_risk ?? best.summary.avg_risk,
      elevated_pct: best.summary.elevated_pct,
      departureMs: departureMs + offset * 3600000,
      arrivalMs,
    });
  }
  const ranked = [...rows].sort((a, b) =>
    compareKeys(
      [a.severe_miles, a.high_miles, a.ranking_avg_risk, a.arrivalMs],
      [b.severe_miles, b.high_miles, b.ranking_avg_risk, b.arrivalMs]
    )
  );
  return { rows, safest: ranked[0] ?? null };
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
  if (s.max_risk_score === 0) {
    return "Forecast unavailable for this route — treat conditions as unknown, not safe.";
  }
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

/** Worst checkpoint of a route in the current view (highest score, then wind). */
export function worstCheckpoint(route, sliderHour, departureOffset = 0, departureIso = null) {
  let worst = null;
  route.checkpoints.forEach((cp) => {
    const at = checkpointAt(cp, sliderHour, departureOffset, departureIso);
    if (at.score === 0) return; // Unknown is not "worst weather", it is no data.
    if (
      !worst ||
      at.score > worst.at.score ||
      (at.score === worst.at.score && (at.wind_mph ?? 0) > (worst.at.wind_mph ?? 0))
    ) {
      worst = { cp, at };
    }
  });
  return worst;
}
