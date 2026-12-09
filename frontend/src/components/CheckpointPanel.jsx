import { checkpointAt, explainCheckpoint, formatEta, riskColor, riskName, shiftedEtaIso } from "../risk";

function bigValue(value, digits) {
  return value === null || value === undefined ? "—" : value.toFixed(digits);
}

/**
 * Detail panel for one selected checkpoint: big weather numbers for the
 * current view (slider hour when active, ETA otherwise), the risk chip,
 * a plain-language rule explanation, and forecast provenance. Renders in
 * the sidebar flow; on mobile it stacks as a bottom-sheet-style card.
 */
export default function CheckpointPanel({
  route,
  selectedCheckpoint,
  sliderHour,
  departureOffset = 0,
  departureIso = null,
  loadWeightLb,
  weatherProvider,
  forecastFetchedAt,
  onClose,
}) {
  if (!route || selectedCheckpoint === null || selectedCheckpoint === undefined) return null;
  const index = route.checkpoints.findIndex((cp) => cp.distance_miles === selectedCheckpoint);
  if (index < 0) return null;
  const cp = route.checkpoints[index];
  const at = checkpointAt(cp, sliderHour, departureOffset, departureIso);
  const etaIso = shiftedEtaIso(cp, departureOffset);
  const forecastValidIso =
    sliderHour === null
      ? etaIso
      : departureIso
        ? new Date(Date.parse(departureIso) + (departureOffset + sliderHour) * 3600000).toISOString()
        : etaIso;

  return (
    <section className="checkpoint-panel" aria-label={`Checkpoint CP-${index + 1} details`}>
      <div className="checkpoint-panel-head">
        <strong>
          Checkpoint CP-{index + 1} · mile {cp.distance_miles.toFixed(1)}
        </strong>
        <button type="button" className="checkpoint-panel-close" aria-label="Close checkpoint details" onClick={onClose}>
          ×
        </button>
      </div>
      <div className="checkpoint-panel-meta">
        <span>ETA {formatEta(etaIso)}</span>
        <span
          className="risk-chip checkpoint-panel-chip"
          style={{ backgroundColor: riskColor(at.score) }}
        >
          {riskName(at.score)} · {at.score}/5
        </span>
      </div>
      <div className="checkpoint-panel-numbers">
        <div className="checkpoint-panel-number">
          <span className="checkpoint-panel-value">{bigValue(at.wind_mph, 0)}</span>
          <span className="checkpoint-panel-unit">mph wind</span>
        </div>
        <div className="checkpoint-panel-number">
          <span className="checkpoint-panel-value">{bigValue(at.rain_in_hr, 2)}</span>
          <span className="checkpoint-panel-unit">″/h rain</span>
        </div>
        <div className="checkpoint-panel-number">
          <span className="checkpoint-panel-value">{bigValue(at.snow_in_hr, 2)}</span>
          <span className="checkpoint-panel-unit">″/h snow</span>
        </div>
      </div>
      <p className="checkpoint-panel-view">
        {sliderHour === null
          ? "Weather at this checkpoint's ETA."
          : `Weather at +${sliderHour}h forecast.`}
      </p>
      <p className="checkpoint-panel-explain">{explainCheckpoint(at, loadWeightLb)}</p>
      <p className="checkpoint-panel-source">
        Forecast valid {formatEta(forecastValidIso)}
        {weatherProvider && <> · Source: {weatherProvider}</>}
        {forecastFetchedAt && (
          <> · Fetched {formatEta(forecastFetchedAt)}</>
        )}
      </p>
    </section>
  );
}
