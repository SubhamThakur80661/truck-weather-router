import { useMemo } from "react";

import { departureOptions } from "../risk";

function formatClock(ms) {
  return new Date(ms).toLocaleString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

/**
 * Compare departure times: the same routes, with weather re-evaluated at
 * shifted checkpoint ETAs from the hourly forecast already in the plan.
 * Departures rank safest-first (fewest severe miles, then high miles,
 * then average risk, then earliest arrival). Applying a row shifts the
 * whole view — cards, map, slider and checkpoint table — to that
 * departure.
 */
export default function DepartureOptimizer({ routes, departureIso, appliedOffset, onApply }) {
  const { rows, safest } = useMemo(
    () => departureOptions(routes, departureIso),
    [routes, departureIso]
  );

  if (!rows.length) return null;
  const baseline = rows.find((row) => row.offset === 0) ?? rows[0];

  let recommendation;
  if (!safest || safest.offset === 0) {
    recommendation = "Your selected departure is already the safest in the next 24 hours.";
  } else if ((safest.no_travel_miles ?? 0) < (baseline.no_travel_miles ?? 0)) {
    recommendation = `Safest departure: +${safest.offset}h (${formatClock(safest.departureMs)}) — cuts No-Travel exposure from ${(baseline.no_travel_miles ?? 0).toFixed(1)} mi to ${(safest.no_travel_miles ?? 0).toFixed(1)} mi on Route ${safest.bestRouteId}. No-Travel miles rule a departure out first.`;
  } else if (safest.severe_miles < baseline.severe_miles) {
    recommendation = `Safest departure: +${safest.offset}h (${formatClock(safest.departureMs)}) — cuts severe exposure from ${baseline.severe_miles.toFixed(1)} mi to ${safest.severe_miles.toFixed(1)} mi on Route ${safest.bestRouteId}.`;
  } else if (safest.high_miles < baseline.high_miles) {
    recommendation = `Safest departure: +${safest.offset}h (${formatClock(safest.departureMs)}) — cuts high-risk exposure from ${baseline.high_miles.toFixed(1)} mi to ${safest.high_miles.toFixed(1)} mi on Route ${safest.bestRouteId}.`;
  } else {
    recommendation = `Safest departure: +${safest.offset}h (${formatClock(safest.departureMs)}) — lowest average risk (${safest.avg_risk.toFixed(2)} of 5 vs ${baseline.avg_risk.toFixed(2)}) on Route ${safest.bestRouteId}.`;
  }

  return (
    <section className="departure-optimizer" id="departure-optimizer" aria-label="Compare departure times">
      <div className="departure-head">
        <h3>Compare departure times</h3>
        {appliedOffset > 0 && (
          <button type="button" className="link-button" onClick={() => onApply(0)}>
            Back to selected departure
          </button>
        )}
      </div>
      <p className="departure-method">
        Same routes, weather re-evaluated at shifted ETAs. Each row shows that departure's best
        route. Leaving later can dodge weather that leaving now drives into.
      </p>
      <p className="departure-recommendation">{recommendation}</p>
      <div className="departure-rows">
        {rows.map((row) => {
          const applied = row.offset === appliedOffset;
          const isSafest = safest && row.offset === safest.offset;
          return (
            <button
              key={row.offset}
              type="button"
              className={`departure-row${applied ? " applied" : ""}${isSafest ? " safest" : ""}`}
              onClick={() => onApply(row.offset)}
              aria-pressed={applied}
            >
              <span className="departure-when">
                <strong>{row.offset === 0 ? "Selected" : `+${row.offset}h`}</strong>
                <span>{formatClock(row.departureMs)}</span>
                {isSafest && <span className="safest-badge">Safest</span>}
                {applied && <span className="applied-badge">Viewing</span>}
              </span>
              <span className="departure-figures">
                <span>Route {row.bestRouteId}</span>
                {(row.no_travel_miles ?? 0) > 0 && (
                  <span>{row.no_travel_miles.toFixed(1)} No-Travel mi</span>
                )}
                <span>{row.severe_miles.toFixed(1)} severe mi</span>
                <span>{row.high_miles.toFixed(1)} high mi</span>
                <span>avg {row.avg_risk.toFixed(2)}/5</span>
                <span>arrives {formatClock(row.arrivalMs)}</span>
              </span>
            </button>
          );
        })}
      </div>
      <p className="departure-note">
        Only the weather moves — routes and drive times stay the same. Departures whose shifted
        ETAs would leave the 48-hour forecast window are not offered.
      </p>
    </section>
  );
}
