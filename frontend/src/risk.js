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

export const HEAT_GRADIENT = {
  0.2: "#2e9e5b",
  0.45: "#d9b81c",
  0.65: "#e67e22",
  0.85: "#d43d2a",
  1.0: "#7b1fa2",
};

export function formatDuration(totalSeconds) {
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.round((totalSeconds % 3600) / 60);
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
