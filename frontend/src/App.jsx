import { useMemo, useState } from "react";

import { planRoute } from "./api";
import CheckpointList from "./components/CheckpointList";
import MapView from "./components/MapView";
import ErrorBoundary from "./components/ErrorBoundary";
import RouteCards from "./components/RouteCards";
import RouteForm from "./components/RouteForm";

function defaultDeparture() {
  const date = new Date(Date.now() + 60 * 60 * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(
    date.getHours()
  )}:${pad(date.getMinutes())}`;
}

export default function App() {
  const [form, setForm] = useState({
    origin: "Dallas, TX",
    destination: "Chicago, IL",
    departure: defaultDeparture(),
    loadWeightLb: 35000,
    intervalMiles: 25,
  });
  const [result, setResult] = useState(null);
  const [selectedId, setSelectedId] = useState(null);
  // null = colour checkpoints by risk at the truck's ETA; a number 0..48 =
  // colour by the forecast at departure + that many hours (slider mode).
  const [sliderHour, setSliderHour] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);

  const routes = result?.routes ?? [];
  const selectedRoute = routes.find((r) => r.id === selectedId) ?? routes[0] ?? null;

  const sliderLabel = useMemo(() => {
    if (!result) return null;
    const departure = new Date(result.meta.departure_datetime);
    if (sliderHour === null) {
      return "Showing risk at each checkpoint's ETA";
    }
    const forecastTime = new Date(departure.getTime() + sliderHour * 3600 * 1000);
    return `Forecast at +${sliderHour}h — ${forecastTime.toLocaleString(undefined, {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    })}`;
  }, [result, sliderHour]);

  async function handleSubmit() {
    setLoading(true);
    setError(null);
    try {
      const data = await planRoute({
        origin: form.origin,
        destination: form.destination,
        departure: new Date(form.departure),
        loadWeightLb: form.loadWeightLb,
        intervalMiles: form.intervalMiles,
      });
      setResult(data);
      setSelectedId(data.routes[0]?.id ?? null);
      setSliderHour(null);
    } catch (err) {
      setError(err.message);
      setResult(null);
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="app">
      <header className="app-header">
        <h1>Weather-Aware Truck Routing</h1>
        <p>Compare routes by the weather your truck will actually meet, mile by mile.</p>
      </header>

      <div className="layout">
        <aside className="sidebar">
          <RouteForm form={form} onChange={setForm} onSubmit={handleSubmit} loading={loading} />

          {error && <div className="error-banner">{error}</div>}

          {result && (
            <>
              {result.meta.notes.map((note) => (
                <div key={note} className="note-banner">
                  {note}
                </div>
              ))}
              <RouteCards routes={routes} selectedId={selectedRoute?.id} onSelect={setSelectedId} sliderHour={sliderHour} />

              <div className="slider-panel">
                <div className="slider-head">
                  <strong>48-hour forecast</strong>
                  {sliderHour !== null && (
                    <button type="button" className="link-button" onClick={() => setSliderHour(null)}>
                      Back to ETA view
                    </button>
                  )}
                </div>
                <input
                  type="range"
                  min="0"
                  max="48"
                  step="1"
                  value={sliderHour ?? 0}
                  onChange={(event) => setSliderHour(Number(event.target.value))}
                />
                <div className="slider-label">{sliderLabel}</div>
              </div>

              <CheckpointList route={selectedRoute} sliderHour={sliderHour} />
            </>
          )}

          {!result && !error && (
            <p className="empty-state">
              Enter a trip and press <strong>Plan routes</strong> to compare up to three routes with
              weather risk sampled along each one.
            </p>
          )}
        </aside>

        <main className="map-area">
          <ErrorBoundary fallback={<p className="empty-state">The map could not load, but route results are still available on the left.</p>}>
            <MapView
              routes={routes}
              selectedId={selectedRoute?.id ?? null}
              sliderHour={sliderHour}
              meta={result?.meta ?? null}
              onSelectRoute={setSelectedId}
            />
          </ErrorBoundary>
        </main>
      </div>
    </div>
  );
}
