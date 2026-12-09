import { checkpointAt, formatEta, riskColor, riskName, worstCheckpoint } from "../risk";

/**
 * Scrollable checkpoint table for the selected route. Weather values and
 * risk both follow the forecast slider when active (ETA values otherwise),
 * so a row never pairs slider-hour risk with ETA weather.
 */
export default function CheckpointList({ route, sliderHour, onHoverCheckpoint, onFocusCheckpoint }) {
  if (!route) return null;
  const worst = worstCheckpoint(route, sliderHour);
  return (
    <div className="checkpoint-list" id="checkpoint-list">
      <h3>
        Route {route.id} checkpoints
        {sliderHour !== null && <span className="checkpoint-mode"> — weather at +{sliderHour}h forecast</span>}
      </h3>
      {worst && (
        <p className="worst-callout">
          Worst weather: <strong>mile {worst.cp.distance_miles.toFixed(0)}</strong> —{" "}
          <span className="risk-dot" style={{ backgroundColor: riskColor(worst.at.score) }} />
          <strong>{riskName(worst.at.score)}</strong> (wind {worst.at.wind_mph.toFixed(0)} mph, rain{" "}
          {worst.at.rain_in_hr.toFixed(2)}″/h, snow {worst.at.snow_in_hr.toFixed(1)}″/h)
          {sliderHour === null ? ` at ETA ${formatEta(worst.cp.eta_iso)}` : ` at +${sliderHour}h`}.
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
            const at = checkpointAt(cp, sliderHour);
            return (
              <tr
                key={index}
                style={{ animationDelay: `${Math.min(index, 14) * 28}ms` }}
                className="checkpoint-row"
                onMouseEnter={() => onHoverCheckpoint?.(cp.distance_miles)}
                onMouseLeave={() => onHoverCheckpoint?.(null)}
                onClick={() => onFocusCheckpoint?.(cp.distance_miles)}
                title="Click to fly to this checkpoint on the map"
              >
                <td>{cp.distance_miles.toFixed(0)}</td>
                <td>{formatEta(cp.eta_iso)}</td>
                <td>{at.wind_mph.toFixed(0)} mph</td>
                <td>{at.rain_in_hr.toFixed(2)}″/h</td>
                <td>{at.snow_in_hr.toFixed(1)}″/h</td>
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
        ETAs spread the routing engine's total drive time evenly along the route (steady highway
        pace). Rest breaks, fuel stops and traffic are not included — add your own stops on top.
      </p>
    </div>
  );
}
