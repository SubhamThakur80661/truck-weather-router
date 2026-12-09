import { formatDuration, riskColor, summaryAt } from "../risk";

function RiskChip({ level, score }) {
  return (
    <span className="risk-chip" style={{ backgroundColor: riskColor(score) }}>
      {level}
    </span>
  );
}

export default function RouteCards({ routes, selectedId, onSelect, sliderHour }) {
  return (
    <div className="route-cards">
      {routes.map((route) => {
        // Aggregates follow the forecast slider; the Recommended badge
        // stays ETA-based (it ranks the trip as actually driven).
        const s = summaryAt(route, sliderHour);
        const selected = route.id === selectedId;
        return (
          <button
            key={route.id}
            type="button"
            className={`route-card${selected ? " selected" : ""}`}
            onClick={() => onSelect(route.id)}
          >
            <div className="route-card-head">
              <span className="route-card-title">Route {route.id}</span>
              {route.recommended && <span className="recommended-badge">Recommended</span>}
              <RiskChip level={s.max_risk_level} score={s.max_risk_score} />
            </div>
            <div className="route-card-stats">
              <span>{s.distance_miles.toFixed(1)} mi</span>
              <span>{formatDuration(s.duration_seconds)}</span>
              <span>{s.checkpoint_count} checkpoints</span>
            </div>
            <div className="route-card-stats">
              <span>
                Severe miles: <strong>{s.severe_miles.toFixed(1)}</strong>
              </span>
              <span>
                High miles: <strong>{s.high_miles.toFixed(1)}</strong>
              </span>
              <span>
                Avg risk: <strong>{s.avg_risk.toFixed(2)}</strong>
              </span>
            </div>
            {sliderHour !== null && (
              <p className="route-card-reason">Risk figures at +{sliderHour}h forecast.</p>
            )}
            {route.recommended && route.recommendation_reason && (
              <p className="route-card-reason">{route.recommendation_reason}</p>
            )}
          </button>
        );
      })}
    </div>
  );
}
