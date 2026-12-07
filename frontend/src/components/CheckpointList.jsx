import { formatEta, riskColor, riskName } from "../risk";

/**
 * Scrollable checkpoint table for the selected route. Risk shown follows the
 * forecast slider when active, otherwise the truck's ETA risk.
 */
export default function CheckpointList({ route, sliderHour }) {
  if (!route) return null;
  return (
    <div className="checkpoint-list">
      <h3>
        Route {route.id} checkpoints
        {sliderHour !== null && <span className="checkpoint-mode"> — risk at +{sliderHour}h forecast</span>}
      </h3>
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
            const score = sliderHour === null ? cp.risk_score : cp.hourly_risk_scores[sliderHour];
            return (
              <tr key={index}>
                <td>{cp.distance_miles.toFixed(0)}</td>
                <td>{formatEta(cp.eta_iso)}</td>
                <td>{cp.wind_mph.toFixed(0)} mph</td>
                <td>{cp.rain_in_hr.toFixed(2)}″/h</td>
                <td>{cp.snow_in_hr.toFixed(1)}″/h</td>
                <td>
                  <span className="risk-dot" style={{ backgroundColor: riskColor(score) }} />
                  {riskName(score)}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
