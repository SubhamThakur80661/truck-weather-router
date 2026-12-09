import { checkpointAt, riskColor, riskName } from "../risk";

/**
 * Checkpoint timeline synced with the forecast slider: one dot per
 * checkpoint, positioned by road distance, coloured by its risk at the
 * slider hour (ETA risk otherwise). The fill shows how far into the trip
 * the slider hour falls (time fraction of total drive time — approximate,
 * labelled as such). Clicking a dot flies the map to that checkpoint.
 */
export default function TimelineScrubber({ route, sliderHour, onFocusCheckpoint, onSelectCheckpoint, departureOffset = 0, departureIso = null }) {
  if (!route || !route.checkpoints.length) return null;
  const totalMiles = route.checkpoints[route.checkpoints.length - 1].distance_miles || 1;
  const tripHours = (route.summary?.duration_seconds ?? 0) / 3600;
  const progress =
    sliderHour !== null && tripHours > 0 ? Math.min(1, sliderHour / tripHours) : null;

  return (
    <div className="timeline-scrubber">
      <div className="timeline-track" role="group" aria-label="Checkpoint timeline">
        {progress !== null && (
          <div className="timeline-progress" style={{ width: `${progress * 100}%` }} aria-hidden="true" />
        )}
        {route.checkpoints.map((cp) => {
          const at = checkpointAt(cp, sliderHour, departureOffset, departureIso);
          const left = (cp.distance_miles / totalMiles) * 100;
          return (
            <button
              key={cp.distance_miles}
              type="button"
              className="timeline-dot"
              style={{ left: `${left}%`, backgroundColor: riskColor(at.score) }}
              title={`Mile ${cp.distance_miles.toFixed(0)} — ${riskName(at.score)}${at.wind_mph === null || at.wind_mph === undefined ? "" : `, wind ${at.wind_mph.toFixed(0)} mph`}`}
              aria-label={`Fly to checkpoint at mile ${cp.distance_miles.toFixed(0)}, ${riskName(at.score)} risk`}
              onClick={() => {
                onSelectCheckpoint?.(cp.distance_miles);
                onFocusCheckpoint(cp.distance_miles);
              }}
            />
          );
        })}
      </div>
      <div className="timeline-scale" aria-hidden="true">
        <span>Mile 0</span>
        <span>{progress !== null ? `Truck ≈ ${Math.round(progress * 100)}% through the trip at +${sliderHour}h` : "Tap a dot to fly to that checkpoint"}</span>
        <span>Mile {totalMiles.toFixed(0)}</span>
      </div>
    </div>
  );
}
