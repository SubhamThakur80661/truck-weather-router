"""External service clients: Nominatim geocoding, OSRM routing, Open-Meteo weather.

All three services are free and need no API key. Network access is isolated
in this module so the rest of the app (and the tests) can mock it cleanly.
"""

import math
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone

import requests

from .geo import haversine_miles

USER_AGENT = "TruckWeatherRouter/1.0 (take-home assessment project)"
NOMINATIM_URL = "https://nominatim.openstreetmap.org/search"
OSRM_URL = "https://router.project-osrm.org/route/v1/driving"
OPEN_METEO_URL = "https://api.open-meteo.com/v1/forecast"
HTTP_TIMEOUT = 20
METERS_PER_MILE = 1609.344


class GeocodeError(Exception):
    """Raised when a place name cannot be geocoded (client error)."""


class RoutingError(Exception):
    """Raised when the routing service fails or finds no route (upstream error)."""


class WeatherError(Exception):
    """Raised when the weather service fails (upstream error)."""


# ---------------------------------------------------------------------------
# Geocoding (Nominatim)
# ---------------------------------------------------------------------------

_geocode_cache = {}
_last_geocode_call = 0.0


def geocode(query):
    """Resolve a place name to {name, lat, lng}. Results are cached in memory."""
    key = query.strip().lower()
    if key in _geocode_cache:
        return _geocode_cache[key]

    # Nominatim usage policy: at most 1 request/second.
    global _last_geocode_call
    wait = 1.1 - (time.monotonic() - _last_geocode_call)
    if wait > 0:
        time.sleep(wait)
    _last_geocode_call = time.monotonic()

    try:
        response = requests.get(
            NOMINATIM_URL,
            params={"format": "json", "limit": 1, "q": query},
            headers={"User-Agent": USER_AGENT},
            timeout=HTTP_TIMEOUT,
        )
        response.raise_for_status()
        results = response.json()
    except (requests.RequestException, ValueError) as exc:
        raise GeocodeError(f"Geocoding service error for '{query}'.") from exc

    if not results:
        raise GeocodeError(f"Could not find a location for '{query}'.")
    top = results[0]
    place = {
        "name": top.get("display_name", query),
        "lat": float(top["lat"]),
        "lng": float(top["lon"]),
    }
    _geocode_cache[key] = place
    return place


# ---------------------------------------------------------------------------
# Routing (OSRM)
# ---------------------------------------------------------------------------


def _get_with_retry(url, params, error):
    """GET JSON with one retry on transient failures (network errors, 5xx).

    Client errors (4xx) fail fast; 429 gets a clear rate-limit message.
    ``error`` is the exception instance to raise on final failure.
    """
    last_error = None
    for attempt in range(2):
        try:
            response = requests.get(
                url,
                params=params,
                headers={"User-Agent": USER_AGENT},
                timeout=HTTP_TIMEOUT,
            )
        except requests.RequestException as exc:
            last_error = exc
            if attempt == 0:
                time.sleep(1.5)
                continue
            break
        if response.status_code == 429:
            raise error.__class__(
                "Upstream rate limit reached; please try again in a few minutes."
            )
        if response.status_code >= 500 and attempt == 0:
            time.sleep(1.5)
            continue
        try:
            response.raise_for_status()
            return response.json()
        except (requests.RequestException, ValueError) as exc:
            last_error = exc
            break
    raise error from last_error


def _osrm_request(coordinates, alternatives=1):
    """Call OSRM for a list of (lat, lng) waypoints; return raw route dicts."""
    path = ";".join(f"{lng},{lat}" for lat, lng in coordinates)
    payload = _get_with_retry(
        f"{OSRM_URL}/{path}",
        {
            "alternatives": alternatives,
            "overview": "full",
            "geometries": "geojson",
            "steps": "false",
        },
        RoutingError("Routing service request failed."),
    )

    if payload.get("code") != "Ok" or not payload.get("routes"):
        raise RoutingError("No driving route found between these locations.")
    return payload["routes"]


def _normalise_route(raw):
    """Convert an OSRM route into {distance_miles, duration_seconds, geometry}."""
    geometry = [[lat, lng] for lng, lat in raw["geometry"]["coordinates"]]
    return {
        "distance_miles": raw["distance"] / METERS_PER_MILE,
        "duration_seconds": raw["duration"],
        "geometry": geometry,
    }


def _is_duplicate(candidate, existing):
    """Two routes are duplicates if distance and duration are both within 2%."""
    for route in existing:
        dist_close = abs(candidate["distance_miles"] - route["distance_miles"]) <= 0.02 * max(
            route["distance_miles"], 1.0
        )
        dur_close = abs(candidate["duration_seconds"] - route["duration_seconds"]) <= 0.02 * max(
            route["duration_seconds"], 1.0
        )
        if dist_close and dur_close:
            return True
    return False


def _via_point_variants(origin, destination, base_route):
    """Generate alternative routes via a point offset from the route midpoint.

    The via point sits perpendicular to the origin->destination direction at
    the base route's midpoint, offset by 0.3-0.5 degrees scaled by trip
    length (longer trips need a bigger nudge to change the corridor).
    """
    geometry = base_route["geometry"]
    mid_lat, mid_lng = geometry[len(geometry) // 2]

    dy = destination["lat"] - origin["lat"]
    dx = destination["lng"] - origin["lng"]
    length = math.hypot(dx, dy) or 1.0
    perp_x, perp_y = -dy / length, dx / length

    total_miles = haversine_miles(origin["lat"], origin["lng"], destination["lat"], destination["lng"])
    delta = min(0.5, max(0.3, total_miles / 1500.0))

    variants = []
    for sign in (1, -1):
        via = (mid_lat + sign * delta * perp_y, mid_lng + sign * delta * perp_x)
        try:
            raw_routes = _osrm_request(
                [(origin["lat"], origin["lng"]), via, (destination["lat"], destination["lng"])],
                alternatives=1,
            )
        except RoutingError:
            continue
        variants.append(_normalise_route(raw_routes[0]))
    return variants


def get_routes(origin, destination):
    """Return up to 3 distinct routes between two geocoded places."""
    raw_routes = _osrm_request(
        [(origin["lat"], origin["lng"]), (destination["lat"], destination["lng"])],
        alternatives=3,
    )
    routes = []
    for raw in raw_routes:
        route = _normalise_route(raw)
        if not _is_duplicate(route, routes):
            routes.append(route)

    if len(routes) < 3:
        for variant in _via_point_variants(origin, destination, routes[0]):
            if len(routes) >= 3:
                break
            if not _is_duplicate(variant, routes):
                routes.append(variant)

    return routes[:3]


# ---------------------------------------------------------------------------
# Weather (Open-Meteo)
# ---------------------------------------------------------------------------

WEATHER_CHUNK_SIZE = 5  # coordinates per request: small batches are kinder
# to the free tier's per-IP rate limits, and each chunk is cached separately
# so partial progress survives a transient upstream failure.


def _fetch_weather_chunk(coordinates):
    """Fetch hourly forecasts for a chunk of (lat, lng) pairs in one call."""
    latitudes = ",".join(f"{lat:.4f}" for lat, _ in coordinates)
    longitudes = ",".join(f"{lng:.4f}" for _, lng in coordinates)
    payload = _get_with_retry(
        OPEN_METEO_URL,
        {
            "latitude": latitudes,
            "longitude": longitudes,
            "hourly": "wind_speed_10m,precipitation,snowfall",
            "wind_speed_unit": "mph",
            "precipitation_unit": "inch",
            "forecast_days": 7,
            "timezone": "UTC",
        },
        WeatherError("Weather service request failed."),
    )

    # Single-coordinate responses are objects; multi-coordinate are lists.
    locations = payload if isinstance(payload, list) else [payload]
    if len(locations) != len(coordinates):
        raise WeatherError("Weather service returned an unexpected response.")

    forecasts = []
    for location in locations:
        hourly = location.get("hourly") or {}
        times = hourly.get("time") or []
        if not times:
            raise WeatherError("Weather service returned no hourly data.")
        forecasts.append(
            {
                "times": [_parse_hour(t) for t in times],
                "wind_mph": hourly.get("wind_speed_10m") or [],
                "rain_in_hr": hourly.get("precipitation") or [],
                "snow_in_hr": hourly.get("snowfall") or [],
            }
        )
    return forecasts


_weather_cache = {}  # (lat, lng) rounded to 2dp -> (fetched_at, forecast)
_weather_cache_lock = threading.Lock()
WEATHER_CACHE_TTL = 1800  # seconds


def _cache_key(lat, lng):
    # ~1 km grid: routes share corridors, so nearby checkpoints reuse one
    # forecast. This also keeps us well inside the free API's rate limits.
    return (round(lat, 2), round(lng, 2))


def fetch_weather(coordinates):
    """Fetch hourly forecasts for many coordinates.

    Coordinates are deduplicated on a ~1 km grid and cached for 30 minutes,
    so overlapping routes and repeat plans cost almost no API calls.
    """
    now = time.monotonic()
    forecasts = [None] * len(coordinates)
    missing = {}  # cache key -> representative coordinate
    for index, (lat, lng) in enumerate(coordinates):
        key = _cache_key(lat, lng)
        cached = _weather_cache.get(key)
        if cached and now - cached[0] < WEATHER_CACHE_TTL:
            forecasts[index] = cached[1]
        elif key not in missing:
            missing[key] = (lat, lng)

    if missing:
        keys = list(missing)
        chunks = [
            (keys[start : start + WEATHER_CHUNK_SIZE], [missing[k] for k in keys[start : start + WEATHER_CHUNK_SIZE]])
            for start in range(0, len(keys), WEATHER_CHUNK_SIZE)
        ]

        def fetch_chunk(chunk_keys, chunk_coords):
            fetched = _fetch_weather_chunk(chunk_coords)
            # Cache each chunk as soon as it lands: if a sibling chunk fails
            # (e.g. a transient rate limit), the next request reuses this
            # progress instead of starting over.
            with _weather_cache_lock:
                for key, forecast in zip(chunk_keys, fetched):
                    _weather_cache[key] = (now, forecast)

        # Chunks are independent HTTP calls; fetching them concurrently keeps
        # plan latency low even for long routes with many checkpoints.
        first_error = None
        with ThreadPoolExecutor(max_workers=5) as pool:
            futures = [pool.submit(fetch_chunk, ck, cc) for ck, cc in chunks]
            for future in futures:
                try:
                    future.result()
                except WeatherError as exc:
                    first_error = first_error or exc
        if first_error is not None:
            raise first_error

    for index, (lat, lng) in enumerate(coordinates):
        if forecasts[index] is None:
            forecasts[index] = _weather_cache[_cache_key(lat, lng)][1]
    return forecasts


def _parse_hour(value):
    """Parse an Open-Meteo hourly timestamp (UTC, e.g. '2026-12-07T14:00')."""
    return datetime.fromisoformat(value).replace(tzinfo=timezone.utc)


def weather_at(forecast, moment):
    """Hourly values nearest to ``moment`` (clamped to the forecast range)."""
    times = forecast["times"]
    idx = min(range(len(times)), key=lambda i: abs((times[i] - moment).total_seconds()))

    def _value(series):
        if idx < len(series) and series[idx] is not None:
            return float(series[idx])
        return 0.0

    return {
        "wind_mph": _value(forecast["wind_mph"]),
        "rain_in_hr": _value(forecast["rain_in_hr"]),
        "snow_in_hr": _value(forecast["snow_in_hr"]),
    }
