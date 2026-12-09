import { explainRecommendation, formatDuration, riskColor, routeVerdict, summaryAt } from "../risk";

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

            <div className="route-card-big">
              <div className="big-stat">
                <span className="big-number" style={{ color: riskColor(4) }}>
                  {s.severe_miles.toFixed(1)}
                </span>
                <span className="big-label">severe-weather miles</span>
              </div>
              <div className="big-stat">
                <span className="big-number" style={{ color: riskColor(3) }}>
                  {s.high_miles.toFixed(1)}
                </span>
                <span className="big-label">high-risk miles</span>
              </div>
              <div className="big-stat">
                <span className="big-number">{formatDuration(s.duration_seconds)}</span>
                <span className="big-label">drive time</span>
              </div>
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
