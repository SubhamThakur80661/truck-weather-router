import { useEffect, useMemo, useRef, useState } from "react";

import { planRoute } from "./api";
import CheckpointList from "./components/CheckpointList";
import CheckpointPanel from "./components/CheckpointPanel";
import DepartureOptimizer from "./components/DepartureOptimizer";
import MapView from "./components/MapView";
import ErrorBoundary from "./components/ErrorBoundary";
import RouteCards from "./components/RouteCards";
import RouteForm from "./components/RouteForm";
import TimelineScrubber from "./components/TimelineScrubber";
import { RISK_LEVELS, formatDuration, formatEta, rankingKey, summaryAt } from "./risk";

const LOADING_STAGES = [
  { atMs: 0, label: "Resolving origin and destination…" },
  { atMs: 2500, label: "Generating route alternatives…" },
  { atMs: 5000, label: "Placing weather checkpoints…" },
  { atMs: 8000, label: "Fetching checkpoint forecasts…" },
  { atMs: 12000, label: "Scoring risk and ranking routes…" },
];

const REDUCED_MOTION =
  typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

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
  // Applied departure shift (hours) from the departure optimizer. 0 = the
  // departure in the form; >0 re-evaluates every ETA's weather that many
  // hours later, from the hourly forecast already in the payload.
  const [departureOffset, setDepartureOffset] = useState(0);
  const [fetchedAt, setFetchedAt] = useState(null);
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
  // Checkpoint (by distance_miles) shown in the detail panel, or null.
  const [selectedCheckpoint, setSelectedCheckpoint] = useState(null);
  // Forecast play/pause for the 48h slider. Never autoplays on load.
  const [isPlaying, setIsPlaying] = useState(false);
  // Loading progression stage index (advances by elapsed time).
  const [loadingStage, setLoadingStage] = useState(0);
  const loadingStartedRef = useRef(null);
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

  const baseRoutes = result?.routes ?? [];
  const departureIso = result?.meta?.departure_datetime ?? null;

  // Routes as viewed at the applied departure: summaries ALWAYS
  // recomputed from checkpoints (so No-Travel/Severe split and coverage
  // are right against old and new backends) and the Recommended badge
  // re-ranked with the No-Travel-first key for that departure.
  const routes = useMemo(() => {
    if (!departureIso) return baseRoutes;
    const evaluated = baseRoutes.map((route) => ({
      ...route,
      summary: summaryAt(route, null, departureOffset, departureIso),
    }));
    const ranked = [...evaluated].sort((a, b) => {
      const ka = rankingKey(a.summary);
      const kb = rankingKey(b.summary);
      for (let i = 0; i < ka.length; i += 1) {
        if (ka[i] !== kb[i]) return ka[i] - kb[i];
      }
      return 0;
    });
    const bestId = ranked[0]?.id;
    return evaluated.map((route) => ({ ...route, recommended: route.id === bestId }));
  }, [baseRoutes, departureOffset, departureIso]);

  const selectedRoute = routes.find((r) => r.id === selectedId) ?? routes[0] ?? null;

  // Safety honesty: when every route carries severe/No-Travel exposure at
  // the viewed departure, say so plainly instead of implying the
  // least-risk route is safe.
  const noSafeRoute =
    routes.length > 0 &&
    routes.every(
      (route) => route.summary.severe_miles + (route.summary.no_travel_miles ?? 0) > 0
    );

  // KPI strip figures: selected route at the applied departure, ETA-view
  // semantics (not the slider hour).
  const kpiSummary = selectedRoute
    ? summaryAt(selectedRoute, null, departureOffset, departureIso)
    : null;
  const kpiArrivalIso =
    kpiSummary && departureIso
      ? new Date(
          Date.parse(departureIso) + departureOffset * 3600000 + kpiSummary.duration_seconds * 1000
        ).toISOString()
      : null;

  // Forecast playback: advance the slider 1h per step until the end of
  // the forecast window, then stop. Reduced-motion uses a slower step;
  // playback is always user-initiated.
  const maxSliderHour = 48 - departureOffset;
  useEffect(() => {
    if (!isPlaying) return undefined;
    const stepMs = REDUCED_MOTION ? 1000 : 700;
    const timer = setInterval(() => {
      setSliderHour((current) => {
        const next = (current ?? 0) + 1;
        if (next >= maxSliderHour) {
          setIsPlaying(false);
          return maxSliderHour;
        }
        return next;
      });
    }, stepMs);
    return () => clearInterval(timer);
  }, [isPlaying, maxSliderHour]);

  const playbackFinished = sliderHour !== null && sliderHour >= maxSliderHour;
  const togglePlayback = () => {
    if (isPlaying) {
      setIsPlaying(false);
      return;
    }
    if (sliderHour === null || playbackFinished) setSliderHour(0);
    setIsPlaying(true);
  };

  // Loading progression: stages advance by elapsed time in pipeline
  // order (no fake percentages); the last stage holds until done.
  useEffect(() => {
    if (!loading) {
      loadingStartedRef.current = null;
      setLoadingStage(0);
      return undefined;
    }
    loadingStartedRef.current = Date.now();
    setLoadingStage(0);
    const timer = setInterval(() => {
      const elapsed = Date.now() - (loadingStartedRef.current ?? Date.now());
      let stage = 0;
      LOADING_STAGES.forEach((s, i) => {
        if (elapsed >= s.atMs) stage = i;
      });
      setLoadingStage(stage);
    }, 250);
    return () => clearInterval(timer);
  }, [loading]);

  // A route switch invalidates any checkpoint selection from the old route.
  useEffect(() => {
    setSelectedCheckpoint(null);
  }, [selectedId]);

  const sliderLabel = useMemo(() => {
    if (!result) return null;
    const departure = new Date(result.meta.departure_datetime);
    if (sliderHour === null) {
      return departureOffset > 0
        ? `Showing risk at each checkpoint's ETA (departing +${departureOffset}h)`
        : "Showing risk at each checkpoint's ETA";
    }
    const forecastTime = new Date(departure.getTime() + (departureOffset + sliderHour) * 3600 * 1000);
    return `Forecast at +${sliderHour}h — ${forecastTime.toLocaleString(undefined, {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    })}`;
  }, [result, sliderHour, departureOffset]);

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
      setIsPlaying(false);
      setSelectedCheckpoint(null);
      setDepartureOffset(0);
      setFetchedAt(new Date());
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

          <p className="disclosure-note">
            Honest limit: routes follow the public road network (OSRM / Valhalla) and do not yet
            account for truck height or weight restrictions, low bridges, or truck-prohibited
            roads. Weather risk <em>is</em> load-aware — check restrictions for your vehicle
            before driving.
          </p>

          {error && <div className="error-banner">{error}</div>}

          {loading && (
            <div className="loading-stages" role="status" aria-label="Planning routes">
              <ol>
                {LOADING_STAGES.map((stage, index) => (
                  <li
                    key={stage.label}
                    className={
                      index < loadingStage ? "done" : index === loadingStage ? "active" : "pending"
                    }
                  >
                    <span className="loading-stage-mark" aria-hidden="true">
                      {index < loadingStage ? "✓" : index === loadingStage ? "●" : "○"}
                    </span>
                    {stage.label}
                  </li>
                ))}
              </ol>
            </div>
          )}

          {result && (
            <div key={planCount} ref={resultsRef} className={`results${loading ? " results-loading" : ""}`}>
              {result.meta.notes.map((note) => (
                <div key={note} className="note-banner">
                  {note}
                </div>
              ))}
              <p className="freshness-line">
                Forecast fetched{" "}
                {(result.meta.forecast_fetched_at
                  ? new Date(result.meta.forecast_fetched_at)
                  : fetchedAt
                )?.toLocaleString(undefined, {
                  month: "short",
                  day: "numeric",
                  hour: "numeric",
                  minute: "2-digit",
                }) ?? "just now"}
                {result.meta.weather_provider && <> · Source: {result.meta.weather_provider}</>}
              </p>
              {noSafeRoute && (
                <div className="no-safe-banner" role="alert">
                  <strong>No route currently meets the safety rules.</strong> Every option crosses
                  severe or No-Travel weather at this departure — the least-risk route is shown,
                  but it is not safe. Consider delaying departure:{" "}
                  <button
                    type="button"
                    className="link-button"
                    onClick={() =>
                      document
                        .getElementById("departure-optimizer")
                        ?.scrollIntoView({ behavior: "smooth", block: "start" })
                    }
                  >
                    compare departure times
                  </button>
                  .
                </div>
              )}
              {selectedRoute && kpiSummary && (
                <section className="kpi-strip" aria-label="Selected route summary">
                  <span className="kpi-strip-label">Selected route — Route {selectedRoute.id}</span>
                  <div className="kpi-strip-items">
                    <span className="kpi-item">
                      <strong>{kpiSummary.distance_miles.toFixed(1)} mi</strong>
                      <span>Distance</span>
                    </span>
                    <span className="kpi-item">
                      <strong>{formatDuration(kpiSummary.duration_seconds)}</strong>
                      <span>Drive time</span>
                    </span>
                    <span className="kpi-item">
                      <strong>{kpiArrivalIso ? formatEta(kpiArrivalIso) : "—"}</strong>
                      <span>Arrival</span>
                    </span>
                    <span className="kpi-item">
                      <strong>{(kpiSummary.elevated_pct ?? 0).toFixed(1)}%</strong>
                      <span>Elevated-risk exposure</span>
                    </span>
                    <span className="kpi-item">
                      <strong>{Math.round(kpiSummary.coverage_pct ?? 100)}%</strong>
                      <span>Weather coverage</span>
                    </span>
                  </div>
                </section>
              )}

              <RouteCards routes={routes} selectedId={selectedRoute?.id} onSelect={setSelectedId} sliderHour={sliderHour} onHoverRoute={setHoverRouteId} departureOffset={departureOffset} departureIso={departureIso} />

              <DepartureOptimizer
                routes={baseRoutes}
                departureIso={departureIso}
                appliedOffset={departureOffset}
                onApply={(offset) => {
                  setDepartureOffset(offset);
                  setSliderHour(null);
                  setIsPlaying(false);
                }}
              />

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
                  “No-Travel miles” counts road miles scored No Travel and “severe miles” counts
                  Severe only — the two are never merged; “high-risk miles” counts miles scored
                  High. Routes rank with a No Travel veto first (any No-Travel miles lose before
                  anything else), then fewest severe miles, fewest high miles, lowest average
                  risk, then shortest drive time. If the forecast is missing for a checkpoint it
                  shows as Unknown — never counted as safe, and in the ranking it counts as High
                  risk.
                </p>
              </details>

              <div className="slider-panel">
                <div className="slider-head">
                  <strong>48-hour forecast</strong>
                  {sliderHour !== null && (
                    <button
                      type="button"
                      className="link-button"
                      onClick={() => {
                        setIsPlaying(false);
                        setSliderHour(null);
                      }}
                    >
                      Back to ETA view
                    </button>
                  )}
                </div>
                <div className="slider-controls">
                  <button
                    type="button"
                    className="play-button"
                    onClick={togglePlayback}
                    aria-pressed={isPlaying}
                    aria-label={
                      isPlaying
                        ? "Pause forecast animation"
                        : playbackFinished
                          ? "Replay forecast animation"
                          : "Play forecast animation"
                    }
                  >
                    {isPlaying ? "Pause" : playbackFinished ? "Replay" : "Play"}
                  </button>
                  <input
                    type="range"
                    min="0"
                    max={48 - departureOffset}
                    step="1"
                    value={sliderHour ?? 0}
                    aria-label="Forecast hour offset, 0 to 48 hours. Use arrow keys to step."
                    onChange={(event) => {
                      setIsPlaying(false);
                      setSliderHour(Number(event.target.value));
                    }}
                  />
                </div>
                <div className="slider-label">{sliderLabel}</div>
                <TimelineScrubber route={selectedRoute} sliderHour={sliderHour} onFocusCheckpoint={focusOnCheckpoint} onSelectCheckpoint={setSelectedCheckpoint} departureOffset={departureOffset} departureIso={departureIso} />
              </div>

              <CheckpointPanel
                route={selectedRoute}
                selectedCheckpoint={selectedCheckpoint}
                sliderHour={sliderHour}
                departureOffset={departureOffset}
                departureIso={departureIso}
                loadWeightLb={result.meta.load_weight_lb}
                weatherProvider={result.meta.weather_provider}
                forecastFetchedAt={result.meta.forecast_fetched_at}
                onClose={() => setSelectedCheckpoint(null)}
              />

              <CheckpointList route={selectedRoute} sliderHour={sliderHour} onHoverCheckpoint={setHighlightCheckpoint} onFocusCheckpoint={focusOnCheckpoint} onSelectCheckpoint={setSelectedCheckpoint} selectedCheckpoint={selectedCheckpoint} departureOffset={departureOffset} departureIso={departureIso} />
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
              onSelectCheckpoint={setSelectedCheckpoint}
              hoverRouteId={hoverRouteId}
              highlightCheckpoint={highlightCheckpoint}
              focusCheckpoint={focusCheckpoint}
              departureOffset={departureOffset}
            />
          </ErrorBoundary>
        </main>
      </div>
    </div>
  );
}
