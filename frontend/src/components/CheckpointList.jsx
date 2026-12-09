import { checkpointAt, formatEta, riskColor, riskName, shiftedEtaIso, worstCheckpoint } from "../risk";

function fmt(value, digits, suffix) {
  return value === null || value === undefined ? "—" : `${value.toFixed(digits)}${suffix}`;
}

/**
 * Scrollable checkpoint table for the selected route. Weather values and
 * risk both follow the forecast slider when active (ETA values otherwise),
 * so a row never pairs slider-hour risk with ETA weather. An applied
 * departure shift moves every ETA — and its weather — by that many hours.
 * Missing forecast values render as "—" with risk Unknown.
 */
export default function CheckpointList({ route, sliderHour, onHoverCheckpoint, onFocusCheckpoint, onSelectCheckpoint, selectedCheckpoint = null, departureOffset = 0, departureIso = null }) {
  if (!route) return null;
  const worst = worstCheckpoint(route, sliderHour, departureOffset, departureIso);
  return (
    <div className="checkpoint-list" id="checkpoint-list">
      <h3>
        Route {route.id} checkpoints
        {sliderHour !== null && <span className="checkpoint-mode"> — weather at +{sliderHour}h forecast</span>}
        {departureOffset > 0 && <span className="checkpoint-mode"> — departing +{departureOffset}h</span>}
      </h3>
      {worst && (
        <p className="worst-callout">
          Worst weather: <strong>mile {worst.cp.distance_miles.toFixed(0)}</strong> —{" "}
          <span className="risk-dot" style={{ backgroundColor: riskColor(worst.at.score) }} />
          <strong>{riskName(worst.at.score)}</strong> (wind {fmt(worst.at.wind_mph, 0, " mph")}, rain{" "}
          {fmt(worst.at.rain_in_hr, 2, "″/h")}, snow {fmt(worst.at.snow_in_hr, 1, "″/h")})
          {sliderHour === null ? ` at ETA ${formatEta(shiftedEtaIso(worst.cp, departureOffset))}` : ` at +${sliderHour}h`}.
        </p>
      )}
      <table>
        <thead>
          <tr>
            <th>Mile</th>
            <th>ETA</th>
            <th>Wind</th>
            <th>Rain</th>
            <th>Snow</th>
            <th>Risk</th>
          </tr>
        </thead>
        <tbody>
          {route.checkpoints.map((cp, index) => {
            const at = checkpointAt(cp, sliderHour, departureOffset, departureIso);
            return (
              <tr
                key={index}
                style={{ animationDelay: `${Math.min(index, 14) * 28}ms` }}
                className={`checkpoint-row${cp.distance_miles === selectedCheckpoint ? " selected" : ""}`}
                onMouseEnter={() => onHoverCheckpoint?.(cp.distance_miles)}
                onMouseLeave={() => onHoverCheckpoint?.(null)}
                onClick={() => {
                  onSelectCheckpoint?.(cp.distance_miles);
                  onFocusCheckpoint?.(cp.distance_miles);
                }}
                title="Click to fly to this checkpoint on the map"
              >
                <td>{cp.distance_miles.toFixed(0)}</td>
                <td>{formatEta(shiftedEtaIso(cp, departureOffset))}</td>
                <td>{fmt(at.wind_mph, 0, " mph")}</td>
                <td>{fmt(at.rain_in_hr, 2, "″/h")}</td>
                <td>{fmt(at.snow_in_hr, 1, "″/h")}</td>
                <td>
                  <span className="risk-dot" style={{ backgroundColor: riskColor(at.score) }} />
                  {riskName(at.score)}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <p className="eta-note">
        ETAs follow road-segment speeds from the routing engine (faster highways, slower local
        roads), not one average pace. Rest breaks, fuel stops and traffic are not included — add
        your own stops on top.
      </p>
    </div>
  );
}
