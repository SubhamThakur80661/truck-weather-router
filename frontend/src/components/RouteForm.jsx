import PlaceInput from "./PlaceInput";

const INTERVALS = [10, 25, 50];

function toLocalInput(date) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function tomorrowAt(hour) {
  const date = new Date();
  date.setDate(date.getDate() + 1);
  date.setHours(hour, 0, 0, 0);
  return date;
}

const PRESETS = [
  { label: "In 1 hour", value: () => toLocalInput(new Date(Date.now() + 60 * 60 * 1000)) },
  { label: "Tomorrow 8 AM", value: () => toLocalInput(tomorrowAt(8)) },
  { label: "Tomorrow 6 PM", value: () => toLocalInput(tomorrowAt(18)) },
];

export default function RouteForm({ form, onChange, onSubmit, loading }) {
  const update = (field) => (event) => onChange({ ...form, [field]: event.target.value });
  const swap = () => onChange({ ...form, origin: form.destination, destination: form.origin });
  const intervalIndex = Math.max(0, INTERVALS.indexOf(Number(form.intervalMiles)));

  return (
    <form
      className="route-form"
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit();
      }}
    >
      <div className="origin-destination">
        <label>
          Origin
          <PlaceInput
            value={form.origin}
            onChange={(value) => onChange({ ...form, origin: value })}
            placeholder="e.g. Denver, CO"
            required
            ariaLabel="Origin"
          />
        </label>
        <button type="button" className="swap-button" onClick={swap} aria-label="Swap origin and destination" title="Swap origin and destination">
          <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M7 4a1 1 0 0 1 1 1v10.17l2.29-2.3a1 1 0 1 1 1.42 1.42l-4 4a1 1 0 0 1-1.42 0l-4-4A1 1 0 1 1 3.7 12.88L6 15.17V5a1 1 0 0 1 1-1zm10 16a1 1 0 0 1-1-1V8.83L13.7 11.12a1 1 0 1 1-1.42-1.42l4-4a1 1 0 0 1 1.42 0l4 4a1 1 0 1 1-1.42 1.42L18 8.83V19a1 1 0 0 1-1 1z" fill="currentColor" /></svg>
        </button>
        <label>
          Destination
          <PlaceInput
            value={form.destination}
            onChange={(value) => onChange({ ...form, destination: value })}
            placeholder="e.g. Salt Lake City, UT"
            required
            ariaLabel="Destination"
          />
        </label>
      </div>
      <label>
        Departure date &amp; time
        <input type="datetime-local" value={form.departure} onChange={update("departure")} required />
      </label>
      <div className="preset-chips" role="group" aria-label="Departure presets">
        {PRESETS.map((preset) => (
          <button
            key={preset.label}
            type="button"
            className="preset-chip"
            onClick={() => onChange({ ...form, departure: preset.value() })}
          >
            {preset.label}
          </button>
        ))}
      </div>
      <div className="form-row">
        <label>
          Load weight (lb)
          <input
            type="number"
            min="0"
            max="200000"
            step="100"
            value={form.loadWeightLb}
            onChange={update("loadWeightLb")}
            required
          />
        </label>
        <div className="segmented-field">
          <span className="segmented-label" id="interval-label">Weather sample every</span>
          <div className="segmented" role="group" aria-labelledby="interval-label">
            <span className="segmented-thumb" style={{ transform: `translateX(${intervalIndex * 100}%)` }} aria-hidden="true" />
            {INTERVALS.map((miles) => (
              <button
                key={miles}
                type="button"
                className={Number(form.intervalMiles) === miles ? "active" : ""}
                aria-pressed={Number(form.intervalMiles) === miles}
                onClick={() => onChange({ ...form, intervalMiles: miles })}
              >
                {miles} mi
              </button>
            ))}
          </div>
        </div>
      </div>
      <button type="submit" className="primary-button" disabled={loading}>
        {loading ? (
          <>
            <span className="spinner" aria-hidden="true" />
            Planning routes…
          </>
        ) : (
          "Plan routes"
        )}
      </button>
      <p className="form-hint">
        Heavier loads tighten wind limits: over 30,000 lb cannot travel in 45+ mph wind; over
        40,000 lb is Severe at 35+ mph.
      </p>
    </form>
  );
}
