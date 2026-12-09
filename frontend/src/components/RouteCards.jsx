import { useEffect, useRef, useState } from "react";

import { explainRecommendation, formatDuration, riskColor, routeVerdict, summaryAt } from "../risk";

const REDUCED_MOTION =
  typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * Counts from the previous value to the exact target once per change
 * (motion library pattern 12). Lands on the real number; reduced-motion
 * and first paint render the final value immediately.
 */
function useCountUp(target, durationMs = 700) {
  const [value, setValue] = useState(target);
  const fromRef = useRef(target);
  const rafRef = useRef(null);

  useEffect(() => {
    if (REDUCED_MOTION) {
      setValue(target);
      fromRef.current = target;
      return undefined;
    }
    const from = fromRef.current;
    if (from === target) {
      setValue(target);
      return undefined;
    }
    const start = performance.now();
    const tick = (now) => {
      const t = Math.min(1, (now - start) / durationMs);
      const eased = 1 - Math.pow(1 - t, 3);
      const current = from + (target - from) * eased;
      setValue(current);
      fromRef.current = current;
      if (t < 1) {
        rafRef.current = requestAnimationFrame(tick);
      } else {
        setValue(target);
        fromRef.current = target;
      }
    };
    rafRef.current = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafRef.current);
  }, [target, durationMs]);

  return value;
}

function BigStat({ value, format, label, color }) {
  const animated = useCountUp(value);
  return (
    <div className="big-stat">
      <span className="big-number" style={color ? { color } : undefined}>
        {format(animated)}
      </span>
      <span className="big-label">{label}</span>
    </div>
  );
}

function RiskChip({ level, score }) {
  return (
    <span className="risk-chip" style={{ backgroundColor: riskColor(score) }}>
      {level} · {score}/5
    </span>
  );
}

export default function RouteCards({ routes, selectedId, onSelect, sliderHour }) {
  const explanation = explainRecommendation(routes);
  return (
    <div className="route-cards">
      {routes.map((route, index) => {
        // Aggregates follow the forecast slider; the Recommended badge
        // stays ETA-based (it ranks the trip as actually driven).
        const s = summaryAt(route, sliderHour);
        const selected = route.id === selectedId;
        return (
          <button
            key={route.id}
            type="button"
            className={`route-card${selected ? " selected" : ""}`}
            style={{ animationDelay: `${index * 70}ms` }}
            onClick={() => onSelect(route.id)}
          >
            <div className="route-card-head">
              <span className="route-card-title">Route {route.id}</span>
              {route.recommended && <span className="recommended-badge">Recommended</span>}
              <RiskChip level={s.max_risk_level} score={s.max_risk_score} />
            </div>

            <div className="route-card-big">
              <BigStat
                value={s.severe_miles}
                format={(v) => v.toFixed(1)}
                label="severe-weather miles"
                color={riskColor(4)}
              />
              <BigStat
                value={s.high_miles}
                format={(v) => v.toFixed(1)}
                label="high-risk miles"
                color={riskColor(3)}
              />
              <BigStat
                value={s.duration_seconds}
                format={(v) => formatDuration(Math.round(v))}
                label="drive time"
              />
            </div>

            <p className="route-card-verdict">{routeVerdict(s)}</p>

            <div className="route-card-stats">
              <span>{s.distance_miles.toFixed(1)} mi</span>
              <span>{s.checkpoint_count} checkpoints</span>
              <span>
                Avg risk: <strong>{s.avg_risk.toFixed(2)} of 5</strong>
              </span>
            </div>

            {sliderHour !== null && (
              <p className="route-card-reason">Risk figures at +{sliderHour}h forecast.</p>
            )}
            {route.recommended && explanation && (
              <p className="route-card-reason route-card-why">
                <strong>Why this route:</strong> {explanation}
              </p>
            )}
          </button>
        );
      })}
      <p className="risk-scale-note">
        Risk is scored 1 (Low) to 5 (No Travel) at every checkpoint from wind, rain and snow.
        “Severe miles” counts road miles at Severe or No Travel; “high-risk miles” counts miles at
        High. Routes are ranked safest first, then fastest.
      </p>
    </div>
  );
}
