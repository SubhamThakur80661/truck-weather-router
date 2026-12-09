import { checkpointAt, formatEta, riskColor, riskName } from "../risk";

/**
 * Scrollable checkpoint table for the selected route. Weather values and
 * risk both follow the forecast slider when active (ETA values otherwise),
 * so a row never pairs slider-hour risk with ETA weather.
 */
export default function CheckpointList({ route, sliderHour }) {
  if (!route) return null;
  return (
    <div className="checkpoint-list">
      <h3>
        Route {route.id} checkpoints
        {sliderHour !== null && <span className="checkpoint-mode"> — weather at +{sliderHour}h forecast</span>}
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
            const at = checkpointAt(cp, sliderHour);
            return (
              <tr key={index}>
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
    </div>
  );
}
