# Weather-Aware Truck Routing

A weather-intelligence route decision tool for truck trips: plan a trip and
compare up to three driving routes by the weather the truck will actually
meet, mile by mile.

Enter an origin, destination, departure time, load weight and a weather
sampling interval (every 10 / 25 / 50 miles). The app generates three
genuinely distinct route options, samples the forecast at each checkpoint
**at the truck's estimated arrival time there**, scores weather risk per
checkpoint with load-aware rules, recommends the safest route with a
plain-language explanation, and shows everything on an interactive map with
a 0–48 hour forecast heatmap, a departure-time optimizer, and checkpoint
detail panels.

## Live deployment

- **App:** https://truck-weather-router-nu.vercel.app (Vercel, root `frontend/`)
- **API:** https://truck-weather-router-api-z77m.onrender.com (Render free tier;
  first request after idle may take ~30–60 s to wake)
  - Health: `GET /api/health/` → `{"status": "ok"}`
  - Plan: `POST /api/plan-route/`

Deployment config lives in the repo: `render.yaml` provisions the Django API
on Render (gunicorn, `DJANGO_DEBUG=false`, generated `SECRET_KEY`), and the
Vercel project builds `frontend/` with `VITE_API_URL` pointing at the API.
Both redeploy automatically from `main`.

## Architecture

```
┌──────────────────────────── Frontend (React + Vite) ────────────────────────────┐
│  RouteForm (Nominatim autocomplete)   RouteCards (gauges, KPI strip)            │
│  MapView (Leaflet: routes, markers, heatmap, satellite, truck marker)           │
│  Forecast slider + play/pause         Checkpoint timeline + detail panel        │
│  Departure optimizer (client-side re-evaluation from hourly payload)            │
└───────────────────────────────────┬─────────────────────────────────────────────┘
                                    │  POST /api/plan-route/
┌───────────────────────────────────▼─────────────────────────────────────────────┐
│  Django REST API                                                                 │
│  views.py      request validation, checkpoint assembly, response shaping        │
│  services.py   geocoding (Nominatim → Photon), routing (OSRM → Valhalla),       │
│                weather (Open-Meteo → MET Norway), caching, retries              │
│  geo.py        haversine distances, checkpoint sampling, segment-based ETAs     │
│  risk.py       thresholds, load rules, segment-mile summaries, ranking          │
└──────────────────────────────────────────────────────────────────────────────────┘
```

Request flow: geocode both places → fetch up to 3 distinct routes (provider
alternatives filtered by geometry overlap, detour variants if needed) →
sample checkpoints along each route → compute each checkpoint's ETA from
per-segment road speeds → fetch hourly forecasts in batched, cached calls →
score every checkpoint at its ETA (plus 49 hourly scores for the slider) →
aggregate segment-mile exposure → rank routes safest-first.

All third-party services are free and need no API keys:

| Concern   | Service        | Notes                                             |
|-----------|----------------|---------------------------------------------------|
| Geocoding | Nominatim      | Cached in memory; 1 req/s policy honoured; Photon fallback |
| Routing   | OSRM (public)  | `alternatives=3`, `steps=true`; via-point detours; Valhalla fallback |
| Weather   | Open-Meteo     | Batched hourly forecasts; MET Norway fallback     |
| Map tiles | OpenStreetMap / Esri World Imagery | Leaflet + leaflet.heat; Map/Satellite toggle |

Weather responses are deduplicated on a ~1 km grid and cached for 30
minutes, so overlapping routes and repeat plans cost almost no API calls.
Upstream calls retry with backoff on rate limits/server errors, and each
provider has a fallback (Photon, Valhalla, MET Norway) for when a free
public endpoint throttles the host IP. Remaining failures return clean
errors (400 for bad input/geocoding, 502 for routing/weather outages) —
never fabricated data.

## Setup

Requirements: Python 3.10+, Node 18+.

### Backend

```bash
cd truck-weather-router
python3 -m venv venv
./venv/bin/pip install -r requirements.txt
cd backend
../venv/bin/python manage.py runserver 127.0.0.1:8000
```

### Frontend

```bash
cd truck-weather-router/frontend
npm install
npm run dev        # http://localhost:5173
```

The frontend talks to `http://localhost:8000` by default; override with
`VITE_API_URL` (e.g. `VITE_API_URL=http://localhost:8000 npm run dev`).
`npm run build` produces a production bundle in `frontend/dist/`.

## API contract

### `GET /api/health/`

```json
{ "status": "ok" }
```

### `POST /api/plan-route/`

Request:

```json
{
  "origin": "Denver, CO",
  "destination": "Salt Lake City, UT",
  "departure_datetime": "2026-12-10T14:00:00Z",
  "load_weight_lb": 35000,
  "sample_interval_miles": 25
}
```

`sample_interval_miles` must be 10, 25 or 50. `departure_datetime` is ISO
8601 (naive values are treated as UTC).

Response (trimmed; full example in `samples/dallas-chicago.json`):

```json
{
  "routes": [
    {
      "id": 1,
      "distance_miles": 525.7,
      "duration_seconds": 35160,
      "geometry": [[39.7392, -104.9903], "..."],
      "checkpoints": [
        {
          "lat": 39.85, "lng": -105.7,
          "distance_miles": 25.0,
          "eta_iso": "2026-12-10T14:32:10Z",
          "eta_offset_seconds": 1930,
          "wind_mph": 12.4, "rain_in_hr": 0.0, "snow_in_hr": 0.0,
          "risk_score": 1, "risk_level": "Low",
          "hourly_weather": ["49 × {wind_mph, rain_in_hr, snow_in_hr}"],
          "hourly_risk_scores": [1, 1, "... 49 values, departure+0h..+48h"]
        }
      ],
      "summary": {
        "distance_miles": 525.7, "duration_seconds": 35160,
        "no_travel_miles": 0.0, "severe_miles": 0.0, "high_miles": 0.0,
        "unknown_miles": 0.0, "elevated_pct": 0.0, "coverage_pct": 100.0,
        "avg_risk": 1.0, "ranking_avg_risk": 1.0,
        "max_risk_level": "Low", "max_risk_score": 1,
        "checkpoint_count": 22,
        "counts_by_level": { "Low": 22, "Moderate": 0, "High": 0, "Severe": 0, "No Travel": 0, "Unknown": 0 },
        "miles_by_level": { "Low": 525.7, "Moderate": 0.0, "High": 0.0, "Severe": 0.0, "No Travel": 0.0, "Unknown": 0.0 }
      },
      "recommended": true,
      "recommendation_reason": "Equal weather risk profile; shortest travel time (9h 46m).",
      "reason_codes": ["SHORTEST_TRAVEL_TIME"]
    }
  ],
  "meta": {
    "origin": { "name": "Denver, Colorado, United States", "lat": 39.7392, "lng": -104.9903 },
    "destination": { "name": "Salt Lake City, Utah, United States", "lat": 40.7608, "lng": -111.891 },
    "departure_datetime": "2026-12-10T14:00:00Z",
    "load_weight_lb": 35000.0,
    "sample_interval_miles": 25,
    "routes_returned": 3,
    "notes": [],
    "forecast_fetched_at": "2026-12-10T13:58:00Z",
    "weather_provider": "Open-Meteo"
  }
}
```

Routes are returned best-first; exactly one has `"recommended": true` with a
human-readable `recommendation_reason` and machine-readable `reason_codes`.
If fewer than three genuinely distinct routes exist, all available routes
are returned and `meta.notes` states the honest count.

Missing forecast components are returned as `null` with
`risk_level: "Unknown"` — missing data is never presented as calm weather.

## Risk model

Checkpoint risk is the worst of the wind / rain / snow levels after load
adjustments. Levels score Low=1, Moderate=2, High=3, Severe=4, No Travel=5;
Unknown=0 when any forecast component is missing.

| Level     | Wind (mph) | Rain (in/hr) | Snow (in/hr) |
|-----------|------------|--------------|--------------|
| Low       | < 25       | < 0.10       | < 0.5        |
| Moderate  | 25–34      | 0.10–0.25    | 0.5–1.0      |
| High      | 35–44      | 0.25–0.50    | 1.0–2.0      |
| Severe    | 45–54      | 0.50–1.00    | 2.0–3.0      |
| No Travel | ≥ 55       | > 1.00       | > 3.0        |

Load adjustments (wind component):

- Wind ≥ 55 mph → **No Travel** for any load.
- 45–54 mph with load **> 30,000 lb** → **No Travel**.
- 35–44 mph with load **> 40,000 lb** → **Severe**.

### Exposure accounting

Route aggregation uses a segment model: the segment from checkpoint *i* to
*i+1* inherits checkpoint *i*'s risk (the weather met entering that
stretch). Segment miles therefore sum exactly to the route length — no
double-counting, and exposure is measured in **miles**, not checkpoint
counts.

- **No Travel miles** — miles whose segment risk is No Travel.
- **Severe miles** — miles whose segment risk is exactly Severe.
- **High miles** — miles whose segment risk is exactly High.
- **Average risk** — distance-weighted mean segment score over miles with
  forecast data. Unknown miles are excluded from the displayed average and
  reported separately (`unknown_miles`, `coverage_pct`); for ranking they
  count as High so missing data can never make a route look safer.
- **Elevated %** — share of route miles at Moderate risk or worse.

### Recommendation order

1. **Fewest No Travel miles** (safety veto: a route the truck must not
   drive never outranks one it may).
2. Fewest Severe miles.
3. Fewest High miles.
4. Lowest average risk.
5. Shortest travel time.

Tiers 2–5 are the assignment's specified hierarchy; tier 1 resolves the
assignment's silence on where No Travel sits, treating it as a feasibility
veto. When every route has No Travel/Severe exposure, the least-risk route
is still ranked first but the UI states plainly that no route meets the
safety rules — it is never labelled safe.

### Sampling and timing

- Checkpoints are interpolated along the route geometry every N miles
  (haversine distances), including origin and destination.
- Checkpoint ETAs use **per-segment road speeds**: OSRM step durations (or
  Valhalla maneuver times) give a cumulative time-vs-distance profile, and
  each checkpoint's ETA is interpolated from that profile — mountain
  passes and city approaches take the time the router says they take, not
  one average pace. ETAs are monotonic by construction. Rest breaks, fuel
  stops and live traffic are not modelled.
- Weather at a checkpoint is the forecast hour nearest its ETA.
- Each checkpoint also carries `hourly_weather` + `hourly_risk_scores` for
  departure+0h … departure+48h. The forecast slider, heatmap, truck
  position marker and departure optimizer all re-render from this payload,
  so exploring "what if I leave later?" needs no extra requests.

### Route generation

OSRM is asked for 3 alternatives. Candidates are filtered for genuine
distinctness by **geometry overlap**: a candidate sharing more than ~80% of
its sampled points (within 0.75 mi) with an already-accepted route is a
duplicate, however its distance/duration compare. If fewer than three
distinct routes survive, detour variants are generated by routing through
via-points offset perpendicular from the base corridor (two rings of
offsets). If three distinct routes still cannot be found, the API returns
what exists and says so — duplicates are never fabricated.

## Assumptions & limitations

- **Road-network routing**: OSRM/Valhalla public profiles do not apply
  truck height/weight restrictions, low bridges or truck-prohibited roads.
  This limit is disclosed in the UI; weather risk *is* load-aware.
- **ETA model**: segment speeds come from the routing engine's free-flow
  durations; no stops, traffic, or weather slowdowns are modelled.
- **Hourly weather**: Open-Meteo hourly precipitation/snowfall totals are
  treated as per-hour rates. The nearest forecast hour to each ETA is used.
  MET Norway fallback splits precipitation into rain/snow at 0 °C.
- **Forecast horizon**: departures more than ~7 days out clamp to the last
  available forecast hour.
- **Geocoding**: free-text places resolve to Nominatim's top match; the UI
  autocomplete helps pick the intended place, but ambiguous names
  ("Springfield") may still need a state qualifier.
- **Free-tier limits**: the public OSRM/Open-Meteo endpoints are rate
  limited. The backend caches and batches aggressively and reports rate
  limits clearly, but heavy use should move to self-hosted instances.
- Route geometry is stride-simplified to at most ~2,000 points for payload
  size; checkpoint positions are computed from the full geometry.

## Tests

```bash
cd backend
../venv/bin/python manage.py test
```

61 tests cover: wind/rain/snow threshold boundaries (including
exact load-rule edges: 45 mph at 30,000 vs 30,001 lb, 35 mph at 40,000 vs
40,001 lb), worst-component checkpoint risk, segment-mile accounting
(Severe/No Travel split, Unknown handling, coverage), the No Travel veto
and every recommendation tie-break, per-segment ETA interpolation on a
synthetic two-speed route, geometry-overlap route distinctness, checkpoint
spacing, nearest-hour weather selection, provider fallbacks, and the API
end-to-end with mocked geocoding/routing/weather (including 400/502 error
paths). All external HTTP is mocked; tests run offline.

## Project layout

```
truck-weather-router/
├── backend/            Django project (config/ + routing/ app)
├── frontend/           React + Vite app
│   └── src/
│       ├── App.jsx
│       ├── api.js              API client
│       ├── risk.js             Risk model mirror, ranking, explanations
│       └── components/         RouteForm, PlaceInput, RouteCards, MapView,
│                               CheckpointList, CheckpointPanel,
│                               TimelineScrubber, DepartureOptimizer
├── samples/            Captured API responses
├── render.yaml         Render deployment config
├── requirements.txt
└── README.md
```
