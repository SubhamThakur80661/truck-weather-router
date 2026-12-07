# Weather-Aware Truck Routing

A take-home assessment project: plan a truck trip and compare up to three
driving routes by the weather the truck will actually meet along the way.

Enter an origin, destination, departure time, load weight and a weather
sampling interval (every 10 / 25 / 50 miles). The app generates three route
options, samples the forecast at each checkpoint **at the truck's estimated
arrival time there**, scores weather risk per checkpoint, recommends the
safest route, and shows everything on a map with a 0–48 hour forecast
heatmap slider.

## Live deployment

- **App:** https://truck-weather-router-nu.vercel.app (Vercel, root `frontend/`)
- **API:** https://truck-weather-router-api-z77m.onrender.com (Render free tier;
  first request after idle may take ~30–60 s to wake)
  - Health: `GET /api/health/` → `{"status": "ok"}`
  - Plan: `POST /api/plan-route/`

Deployment config lives in the repo: `render.yaml` provisions the Django API
on Render (gunicorn, `DJANGO_DEBUG=false`, generated `SECRET_KEY`), and the
Vercel project builds `frontend/` with `VITE_API_URL` pointing at the API.

## Architecture

```
frontend/   React + Vite single-page app (Leaflet map, heatmap, route cards)
backend/    Django 5 + Django REST Framework API
  routing/
    risk.py       Risk thresholds, load rules, route summaries, recommendation
    geo.py        Haversine distances, checkpoint interpolation, ETAs
    services.py   Nominatim geocoding, OSRM routing, Open-Meteo weather
    views.py      POST /api/plan-route/, GET /api/health/
    tests.py      30 unit/API tests (all external HTTP mocked)
samples/    A captured real API response (Dallas → Chicago)
```

All third-party services are free and need no API keys:

| Concern   | Service        | Notes                                             |
|-----------|----------------|---------------------------------------------------|
| Geocoding | Nominatim      | Cached in memory; 1 req/s policy honoured; Photon fallback |
| Routing   | OSRM (public)  | `alternatives=3`; via-point variants; Valhalla fallback |
| Weather   | Open-Meteo     | Batched hourly forecasts; MET Norway fallback     |
| Map tiles | OpenStreetMap  | Rendered with Leaflet + leaflet.heat              |

Weather responses are deduplicated on a ~1 km grid and cached for 30
minutes, so overlapping routes and repeat plans cost almost no API calls.
Upstream calls retry with backoff on rate limits/server errors, geocoding
falls back to Photon, routing to Valhalla and weather to MET Norway when a
primary free endpoint throttles the host IP, and remaining failures return clean errors (400 for
bad input/geocoding, 502 for routing/weather outages).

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
  "origin": "Dallas, TX",
  "destination": "Chicago, IL",
  "departure_datetime": "2026-12-07T06:00:00Z",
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
      "distance_miles": 966.5,
      "duration_seconds": 61200,
      "geometry": [[32.77627, -96.79686], "..."],
      "checkpoints": [
        {
          "lat": 34.112553, "lng": -93.096008,
          "distance_miles": 250.0,
          "eta_iso": "2026-12-07T10:24:06Z",
          "wind_mph": 8.5, "rain_in_hr": 0.0, "snow_in_hr": 0.0,
          "risk_score": 1, "risk_level": "Low",
          "hourly_risk_scores": [1, 1, "... 49 values, departure+0h..+48h"]
        }
      ],
      "summary": {
        "distance_miles": 966.5, "duration_seconds": 61200,
        "severe_miles": 0.0, "high_miles": 0.0, "avg_risk": 1.0,
        "max_risk_level": "Low", "max_risk_score": 1,
        "checkpoint_count": 40,
        "counts_by_level": { "Low": 40, "Moderate": 0, "High": 0, "Severe": 0, "No Travel": 0 },
        "miles_by_level": { "Low": 966.5, "Moderate": 0.0, "High": 0.0, "Severe": 0.0, "No Travel": 0.0 }
      },
      "recommended": true,
      "recommendation_reason": "Equal weather risk profile; shortest travel time (17h 00m)."
    }
  ],
  "meta": {
    "origin": { "name": "Dallas, Dallas County, Texas, United States", "lat": 32.7762719, "lng": -96.7968559 },
    "destination": { "name": "Chicago, ...", "lat": 41.8755616, "lng": -87.6244212 },
    "departure_datetime": "2026-12-07T06:00:00Z",
    "load_weight_lb": 35000.0,
    "sample_interval_miles": 25,
    "routes_returned": 3,
    "notes": []
  }
}
```

Routes are returned best-first; exactly one has `"recommended": true` with a
human-readable `recommendation_reason`. If fewer than three distinct routes
exist, all available routes are returned and `meta.notes` explains why.

## Risk model

Checkpoint risk is the worst of the wind / rain / snow levels after load
adjustments. Levels score Low=1, Moderate=2, High=3, Severe=4, No Travel=5.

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

Route aggregation uses a segment model: the segment from checkpoint *i* to
*i+1* inherits checkpoint *i*'s risk (the weather met entering that stretch).

- **Severe miles** — miles whose segment risk is Severe or No Travel.
- **High miles** — miles whose segment risk is exactly High.
- **Average risk** — distance-weighted mean segment score.

Recommendation order: 1) fewest Severe miles, 2) fewest High miles,
3) lowest average risk, 4) shortest travel time.

### Sampling and timing

- Checkpoints are interpolated along the route geometry every N miles
  (haversine distances), including origin and destination.
- Checkpoint ETA = departure + (checkpoint distance ÷ route distance) ×
  route duration (constant average speed assumption).
- Weather at a checkpoint is the forecast hour nearest its ETA.
- Each checkpoint also carries `hourly_risk_scores`: risk at
  departure+0h … departure+48h. The frontend slider and heatmap use these
  precomputed scores, so scrubbing the forecast needs no extra requests.

### Route generation

OSRM is asked for 3 alternatives. If it returns fewer distinct routes,
variants are generated by routing through a via-point offset perpendicular
from the route midpoint (±0.3–0.5°, scaled by trip length). Routes within
2% on both distance and duration are treated as duplicates.

## Assumptions & limitations

- **Constant speed**: ETAs assume the truck covers the route at OSRM's
  average speed; no stops, traffic, or weather slowdowns are modelled.
- **Hourly weather**: Open-Meteo hourly precipitation/snowfall totals are
  treated as per-hour rates. The nearest forecast hour to each ETA is used.
- **Forecast horizon**: departures more than ~7 days out clamp to the last
  available forecast hour.
- **Car routing profile**: OSRM's public demo uses the car profile; truck
  restrictions (height, weight, hazmat) are not applied.
- **Geocoding**: free-text places resolve to Nominatim's top match; ambiguous
  names ("Springfield") may need a state/country qualifier.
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

30 tests cover: wind/rain/snow threshold boundaries, load-rule escalations,
worst-component checkpoint risk, segment-mile aggregation, recommendation
ordering (each tie-break level), checkpoint spacing/ETA maths on a synthetic
straight-line route, nearest-hour weather selection, and the API end-to-end
with mocked geocoding/routing/weather (including 400/502 error paths).

## Project layout

```
truck-weather-router/
├── backend/            Django project (config/ + routing/ app)
├── frontend/           React + Vite app
│   └── src/
│       ├── App.jsx
│       ├── api.js              API client
│       ├── risk.js             Risk colours/labels/formatters
│       └── components/         RouteForm, RouteCards, MapView, CheckpointList
├── samples/            Captured API responses
├── requirements.txt
└── README.md
```
