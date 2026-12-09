export default function RouteForm({ form, onChange, onSubmit, loading }) {
  const update = (field) => (event) => onChange({ ...form, [field]: event.target.value });

  return (
    <form
      className="route-form"
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit();
      }}
    >
      <label>
        Origin
        <input value={form.origin} onChange={update("origin")} placeholder="e.g. Denver, CO" required />
      </label>
      <label>
        Destination
        <input
          value={form.destination}
          onChange={update("destination")}
          placeholder="e.g. Salt Lake City, UT"
          required
        />
      </label>
      <label>
        Departure date &amp; time
        <input type="datetime-local" value={form.departure} onChange={update("departure")} required />
      </label>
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
        <label>
          Weather sample every
          <select value={form.intervalMiles} onChange={update("intervalMiles")}>
            <option value="10">10 miles</option>
            <option value="25">25 miles</option>
            <option value="50">50 miles</option>
          </select>
        </label>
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
