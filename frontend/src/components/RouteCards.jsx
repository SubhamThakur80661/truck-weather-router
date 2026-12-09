import { useEffect, useRef, useState } from "react";

import { explainRecommendation, formatDuration, formatEta, riskColor, routeVerdict, summaryAt } from "../risk";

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

/**
 * Animated semicircular gauge for average risk (1–5). The arc sweeps to
 * the exact value with a CSS transition; the number beside it stays exact.
 */
function RiskGauge({ avgRisk }) {
  const fraction = Math.min(1, Math.max(0, (avgRisk - 1) / 4));
  const arcLength = Math.PI * 26; // r=26 semicircle
  const color = riskColor(Math.min(5, Math.max(1, Math.round(avgRisk))));
  return (
    <div className="risk-gauge" aria-hidden="true">
      <svg viewBox="0 0 64 38" width="64" height="38">
        <path d="M6 34 A26 26 0 0 1 58 34" fill="none" stroke="#e3eaf2" strokeWidth="6" strokeLinecap="round" />
        <path
          d="M6 34 A26 26 0 0 1 58 34"
          fill="none"
          stroke={color}
          strokeWidth="6"
          strokeLinecap="round"
          strokeDasharray={arcLength}
          strokeDashoffset={arcLength * (1 - fraction)}
          className="risk-gauge-arc"
        />
      </svg>
      <span className="risk-gauge-value">{avgRisk.toFixed(2)}</span>
      <span className="risk-gauge-label">avg risk / 5</span>
    </div>
  );
}

export default function RouteCards({ routes, selectedId, onSelect, sliderHour, onHoverRoute, departureOffset = 0, departureIso = null }) {
  const explanation = explainRecommendation(routes);
  return (
    <div className="route-cards">
      {routes.map((route, index) => {
        // Aggregates follow the forecast slider and any applied departure
        // shift; the Recommended badge ranks the trip as driven at the
        // departure currently being viewed.
        const s = summaryAt(route, sliderHour, departureOffset, departureIso);
        const selected = route.id === selectedId;
        return (
          <button
            key={route.id}
            type="button"
            className={`route-card${selected ? " selected" : ""}`}
            style={{ animationDelay: `${index * 70}ms` }}
            onClick={() => onSelect(route.id)}
            onMouseEnter={() => onHoverRoute?.(route.id)}
            onMouseLeave={() => onHoverRoute?.(null)}
            onFocus={() => onHoverRoute?.(route.id)}
            onBlur={() => onHoverRoute?.(null)}
          >
            <div className="route-card-head">
              <span className="route-card-title">Route {route.id}</span>
              {route.recommended && <span className="recommended-badge">Recommended</span>}
              <RiskChip level={s.max_risk_level} score={s.max_risk_score} />
              <RiskGauge avgRisk={s.avg_risk} />
            </div>

            <div className="route-card-big">
              {(s.no_travel_miles ?? 0) > 0 && (
                <BigStat
                  value={s.no_travel_miles}
                  format={(v) => v.toFixed(1)}
                  label="No-Travel miles"
                  color={riskColor(5)}
                />
              )}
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
              <span>{(s.elevated_pct ?? 0).toFixed(1)}% of route under elevated risk</span>
              {departureIso && (
                <span>
                  arrives{" "}
                  {formatEta(
                    new Date(
                      Date.parse(departureIso) +
                        departureOffset * 3600000 +
                        s.duration_seconds * 1000
                    ).toISOString()
                  )}
                </span>
              )}
              <span>weather coverage {Math.round(s.coverage_pct ?? 100)}%</span>
            </div>
            {s.unknown_miles > 0 && (
              <p className="route-card-reason">
                Forecast unavailable for {s.unknown_miles.toFixed(1)} mi — shown as Unknown, never
                counted as safe.
              </p>
            )}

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
        “No-Travel miles” and “severe miles” are counted separately (severe miles means Severe
        only); “high-risk miles” counts miles at High. Routes rank with a No Travel veto first —
        any No-Travel miles lose before anything else — then fewest severe miles, fewest high
        miles, lowest average risk, then fastest.
      </p>
    </div>
  );
}
