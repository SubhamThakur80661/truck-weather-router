import { useEffect, useMemo, useRef, useState } from "react";

import { planRoute } from "./api";
import CheckpointList from "./components/CheckpointList";
import MapView from "./components/MapView";
import ErrorBoundary from "./components/ErrorBoundary";
import RouteCards from "./components/RouteCards";
import RouteForm from "./components/RouteForm";
import TimelineScrubber from "./components/TimelineScrubber";
import { RISK_LEVELS } from "./risk";

function defaultDeparture() {
  const date = new Date(Date.now() + 60 * 60 * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(
    date.getHours()
  )}:${pad(date.getMinutes())}`;
}

export default function App() {
  const [form, setForm] = useState({
    // Default demo trip: Denver → Salt Lake City. Live forecast check
    // (2026-12-09) showed genuine differentiation here — the fastest route
    // crosses 30+ mph mountain wind (Moderate) while the recommended route
    // stays all-Low — unlike Dallas→Chicago, which was calm on every route.
    origin: "Denver, CO",
    destination: "Salt Lake City, UT",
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
  // Incremented per successful plan; keying results on it replays the
  // entrance cascade for each new answer (and only then).
  const [planCount, setPlanCount] = useState(0);
  // Cross-surface interactivity: card hover previews its route on the map,
  // checkpoint-row hover grows its marker, timeline/table clicks fly to it.
  const [hoverRouteId, setHoverRouteId] = useState(null);
  const [highlightCheckpoint, setHighlightCheckpoint] = useState(null);
  const [focusCheckpoint, setFocusCheckpoint] = useState(null);
  const focusNonceRef = useRef(0);
  const resultsRef = useRef(null);

  const focusOnCheckpoint = (distance) => {
    focusNonceRef.current += 1;
    setFocusCheckpoint({ distance, nonce: focusNonceRef.current });
  };

  // Bring fresh results into view so the checkpoint table is never hunted for.
  useEffect(() => {
    if (result && resultsRef.current) {
      resultsRef.current.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }, [result]);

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
      setPlanCount((n) => n + 1);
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
        <div className="header-sky" aria-hidden="true">
          <span className="cloud cloud-a" />
          <span className="cloud cloud-b" />
          <span className="cloud cloud-c" />
        </div>
        <p className="header-eyebrow">Mile-by-mile weather risk</p>
        <h1>Weather-Aware Truck Routing</h1>
        <p>Compare routes by the weather your truck will actually meet, mile by mile.</p>
      </header>

      <div className="layout">
        <aside className="sidebar">
          <RouteForm form={form} onChange={setForm} onSubmit={handleSubmit} loading={loading} />

          {error && <div className="error-banner">{error}</div>}

          {result && (
            <div key={planCount} ref={resultsRef} className={`results${loading ? " results-loading" : ""}`}>
              {loading && <div className="loading-banner">Planning routes… sampling weather at every checkpoint.</div>}
              {result.meta.notes.map((note) => (
                <div key={note} className="note-banner">
                  {note}
                </div>
              ))}
              <RouteCards routes={routes} selectedId={selectedRoute?.id} onSelect={setSelectedId} sliderHour={sliderHour} onHoverRoute={setHoverRouteId} />

              <details className="risk-details">
                <summary>How the risk score works</summary>
                <p>
                  Every checkpoint is scored 1 (Low) to 5 (No Travel) — the worst of its wind, rain
                  and snow bands. Heavier loads tighten the wind bands (see the form note).
                </p>
                <table>
                  <thead>
                    <tr>
                      <th>Score</th>
                      <th>Wind</th>
                      <th>Rain</th>
                      <th>Snow</th>
                    </tr>
                  </thead>
                  <tbody>
                    {RISK_LEVELS.map((level) => (
                      <tr key={level.score}>
                        <td>
                          <span className="risk-dot" style={{ backgroundColor: level.color }} />
                          {level.score} · {level.name}
                        </td>
                        <td>{level.wind}</td>
                        <td>{level.rain}</td>
                        <td>{level.snow}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <p>
                  “Severe miles” counts road miles scored Severe or No Travel; “high-risk miles”
                  counts miles scored High. Routes rank by fewest severe miles, then fewest high
                  miles, then lowest average risk, then shortest drive time.
                </p>
              </details>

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
                  aria-label="Forecast hour offset, 0 to 48 hours. Use arrow keys to step."
                  onChange={(event) => setSliderHour(Number(event.target.value))}
                />
                <div className="slider-label">{sliderLabel}</div>
                <TimelineScrubber route={selectedRoute} sliderHour={sliderHour} onFocusCheckpoint={focusOnCheckpoint} />
              </div>

              <CheckpointList route={selectedRoute} sliderHour={sliderHour} onHoverCheckpoint={setHighlightCheckpoint} onFocusCheckpoint={focusOnCheckpoint} />
            </div>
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
              loading={loading}
              onSelectRoute={setSelectedId}
              hoverRouteId={hoverRouteId}
              highlightCheckpoint={highlightCheckpoint}
              focusCheckpoint={focusCheckpoint}
            />
          </ErrorBoundary>
        </main>
      </div>
    </div>
  );
}
