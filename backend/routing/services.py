"""External service clients: geocoding, routing, weather.

Primary services are free and need no API key (Nominatim, OSRM, Open-Meteo).
Because free public endpoints rate-limit shared/datacenter IPs, geocoding
falls back to Photon and routing falls back to Valhalla when the primary
service fails or rate-limits. Network access is isolated in this module so
the rest of the app (and the tests) can mock it cleanly.
"""

import logging
import math
import random
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone

import requests

from .geo import haversine_miles

logger = logging.getLogger(__name__)

USER_AGENT = "TruckWeatherRouter/1.0 (take-home assessment project)"
NOMINATIM_URL = "https://nominatim.openstreetmap.org/search"
PHOTON_URL = "https://photon.komoot.io/api/"
OSRM_URL = "https://router.project-osrm.org/route/v1/driving"
VALHALLA_URL = "https://valhalla1.openstreetmap.de/route"
OPEN_METEO_URL = "https://api.open-meteo.com/v1/forecast"
HTTP_TIMEOUT = 20
METERS_PER_MILE = 1609.344
KM_PER_MILE = 1.609344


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


class _ServiceUnavailable(Exception):
    """Internal: primary service failed; try the fallback provider."""


def geocode(query):
    """Resolve a place name to {name, lat, lng}. Results are cached in memory.

    Nominatim is primary; Photon is the fallback when Nominatim errors or
    rate-limits (its public endpoint restricts datacenter IPs).
    """
    key = query.strip().lower()
    if key in _geocode_cache:
        return _geocode_cache[key]

    try:
        place = _nominatim_place(query)
    except _ServiceUnavailable as exc:
        logger.warning("Nominatim unavailable (%s); falling back to Photon", exc)
        place = _photon_place(query)

    _geocode_cache[key] = place
    return place


def _nominatim_place(query):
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
        if response.status_code != 200:
            raise _ServiceUnavailable(f"Nominatim HTTP {response.status_code}")
        results = response.json()
    except _ServiceUnavailable:
        raise
    except (requests.RequestException, ValueError) as exc:
        raise _ServiceUnavailable(str(exc)) from exc

    if not results:
        raise GeocodeError(f"Could not find a location for '{query}'.")
    top = results[0]
    return {
        "name": top.get("display_name", query),
        "lat": float(top["lat"]),
        "lng": float(top["lon"]),
    }


def _photon_place(query):
    try:
        response = requests.get(
            PHOTON_URL,
            params={"q": query, "limit": 1},
            headers={"User-Agent": USER_AGENT},
            timeout=HTTP_TIMEOUT,
        )
        response.raise_for_status()
        features = (response.json() or {}).get("features") or []
    except (requests.RequestException, ValueError) as exc:
        raise GeocodeError(f"Geocoding service error for '{query}'.") from exc

    if not features:
        raise GeocodeError(f"Could not find a location for '{query}'.")
    feature = features[0]
    lng, lat = feature["geometry"]["coordinates"]
    props = feature.get("properties") or {}
    name_parts = [props.get("name"), props.get("city"), props.get("state"), props.get("country")]
    name = ", ".join(part for part in name_parts if part) or query
    return {"name": name, "lat": float(lat), "lng": float(lng)}


# ---------------------------------------------------------------------------
# Routing (OSRM)
# ---------------------------------------------------------------------------


def _get_with_retry(url, params, error, attempts=4):
    """GET JSON with backoff retries on transient failures.

    Rate limits (429) and server errors (5xx) retry with growing, jittered
    sleeps — free public endpoints throttle shared IPs in bursts, and a
    short wait usually clears it. Other 4xx fail fast. Callers with a fast
    fallback provider pass a smaller ``attempts`` so the fallback engages
    sooner. ``error`` is the exception instance to raise on final failure.
    """
    backoff = [2.0, 5.0, 10.0]
    last_error = None
    rate_limited = False
    for attempt in range(attempts):
        try:
            response = requests.get(
                url,
                params=params,
                headers={"User-Agent": USER_AGENT},
                timeout=HTTP_TIMEOUT,
            )
        except requests.RequestException as exc:
            last_error = exc
            if attempt < attempts - 1:
                time.sleep(backoff[min(attempt, 2)] + random.uniform(0, 1))
                continue
            break
        if response.status_code == 429:
            rate_limited = True
            if attempt < attempts - 1:
                time.sleep(backoff[min(attempt, 2)] + random.uniform(0, 1))
                continue
            break
        if response.status_code >= 500:
            if attempt < attempts - 1:
                time.sleep(backoff[min(attempt, 2)] + random.uniform(0, 1))
                continue
            last_error = requests.HTTPError(f"HTTP {response.status_code}")
            break
        try:
            response.raise_for_status()
            return response.json()
        except (requests.RequestException, ValueError) as exc:
            last_error = exc
            break
    if rate_limited:
        raise error.__class__(
            "Upstream rate limit reached; please try again in a few minutes."
        )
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
        attempts=2,  # Valhalla fallback engages sooner when OSRM throttles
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


def _via_points(origin, destination, base_route):
    """Two via-points offset perpendicular from the base route's midpoint.

    Offset 0.3-0.5 degrees, scaled by trip length (longer trips need a
    bigger nudge to change the corridor).
    """
    geometry = base_route["geometry"]
    mid_lat, mid_lng = geometry[len(geometry) // 2]

    dy = destination["lat"] - origin["lat"]
    dx = destination["lng"] - origin["lng"]
    length = math.hypot(dx, dy) or 1.0
    perp_x, perp_y = -dy / length, dx / length

    total_miles = haversine_miles(origin["lat"], origin["lng"], destination["lat"], destination["lng"])
    delta = min(0.5, max(0.3, total_miles / 1500.0))

    return [
        (mid_lat + sign * delta * perp_y, mid_lng + sign * delta * perp_x)
        for sign in (1, -1)
    ]


def _via_point_variants(origin, destination, base_route):
    """Generate alternative routes via a point offset from the route midpoint."""
    variants = []
    for via in _via_points(origin, destination, base_route):
        try:
            raw_routes = _osrm_request(
                [(origin["lat"], origin["lng"]), via, (destination["lat"], destination["lng"])],
                alternatives=1,
            )
        except RoutingError:
            continue
        variants.append(_normalise_route(raw_routes[0]))
    return variants


def _decode_polyline6(shape):
    """Decode a Valhalla encoded polyline (precision 6) to [[lat, lng], ...]."""
    coordinates = []
    index = 0
    lat = 0
    lng = 0
    while index < len(shape):
        for is_lat in (True, False):
            shift = 0
            value = 0
            while True:
                byte = ord(shape[index]) - 63
                index += 1
                value |= (byte & 0x1F) << shift
                shift += 5
                if byte < 0x20:
                    break
            delta = ~(value >> 1) if value & 1 else value >> 1
            if is_lat:
                lat += delta
            else:
                lng += delta
        coordinates.append([lat / 1e6, lng / 1e6])
    return coordinates


def _valhalla_routes(origin, destination, via=None):
    """Fallback routing via the public Valhalla demo (free, no key).

    Returns normalised routes (primary + up to 2 alternates; no alternates
    when routing through an explicit via-point).
    """
    locations = [{"lat": origin["lat"], "lon": origin["lng"]}]
    if via is not None:
        locations.append({"lat": via[0], "lon": via[1]})
    locations.append({"lat": destination["lat"], "lon": destination["lng"]})
    payload = {
        "locations": locations,
        "costing": "auto",
        "alternates": 0 if via is not None else 2,
        "directions_options": {"units": "miles"},
    }
    try:
        response = requests.post(
            VALHALLA_URL,
            json=payload,
            headers={"User-Agent": USER_AGENT},
            timeout=HTTP_TIMEOUT,
        )
        response.raise_for_status()
        data = response.json()
    except (requests.RequestException, ValueError) as exc:
        raise RoutingError("Routing service request failed.") from exc

    trips = []
    if data.get("trip"):
        trips.append(data["trip"])
    for alternate in data.get("alternates") or []:
        if alternate.get("trip"):
            trips.append(alternate["trip"])
    if not trips:
        raise RoutingError("No driving route found between these locations.")

    routes = []
    for trip in trips:
        legs = trip.get("legs") or []
        if not legs:
            continue
        geometry = []
        for leg in legs:
            points = _decode_polyline6(leg.get("shape") or "")
            geometry.extend(points[1:] if geometry else points)
        summary = trip.get("summary") or {}
        routes.append(
            {
                "distance_miles": float(summary.get("length") or 0),
                "duration_seconds": float(summary.get("time") or 0),
                "geometry": geometry,
            }
        )
    if not routes:
        raise RoutingError("No driving route found between these locations.")
    return routes


def get_routes(origin, destination):
    """Return up to 3 distinct routes between two geocoded places.

    OSRM is primary (alternatives + via-point variants); Valhalla is the
    fallback when OSRM fails or rate-limits.
    """
    try:
        raw_routes = _osrm_request(
            [(origin["lat"], origin["lng"]), (destination["lat"], destination["lng"])],
            alternatives=3,
        )
    except RoutingError as exc:
        logger.warning("OSRM failed (%s); falling back to Valhalla", exc)
        routes = []
        for route in _valhalla_routes(origin, destination):
            if not _is_duplicate(route, routes):
                routes.append(route)
        if len(routes) < 3:
            for via in _via_points(origin, destination, routes[0]):
                if len(routes) >= 3:
                    break
                try:
                    variant = _valhalla_routes(origin, destination, via=via)[0]
                except RoutingError:
                    continue
                if not _is_duplicate(variant, routes):
                    routes.append(variant)
        return routes[:3]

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

WEATHER_CHUNK_SIZE = 20  # coordinates per request: fewer, larger batches
# mean fewer HTTP calls against the free tier's per-IP rate limits, and each
# chunk is cached separately so partial progress survives a transient failure.
MET_NORWAY_URL = "https://api.met.no/weatherapi/locationforecast/2.0/compact"
MS_TO_MPH = 2.23694
MM_TO_INCH = 0.0393701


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


_weather_cache = {}  # (lat, lng) rounded to 2dp -> (fetched_at, forecast, provider)
_weather_cache_lock = threading.Lock()
WEATHER_CACHE_TTL = 1800  # seconds
_last_weather_provider = "Open-Meteo"


def last_weather_provider():
    """Provider(s) behind the most recent fetch_weather call, for the UI."""
    return _last_weather_provider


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
                    _weather_cache[key] = (now, forecast, "Open-Meteo")

        # Chunks are independent HTTP calls; fetching them concurrently keeps
        # plan latency low even for long routes with many checkpoints.
        first_error = None
        with ThreadPoolExecutor(max_workers=3) as pool:
            futures = [pool.submit(fetch_chunk, ck, cc) for ck, cc in chunks]
            for future in futures:
                try:
                    future.result()
                except WeatherError as exc:
                    first_error = first_error or exc
        if first_error is not None:
            # Open-Meteo's free tier throttles shared IPs hard; fall back to
            # MET Norway for whatever is still missing before giving up.
            still_missing = {
                key: coord
                for key, coord in missing.items()
                if not (
                    _weather_cache.get(key)
                    and now - _weather_cache[key][0] < WEATHER_CACHE_TTL
                )
            }
            if still_missing:
                logger.warning(
                    "Open-Meteo failed (%s); falling back to MET Norway for %d points",
                    first_error,
                    len(still_missing),
                )
                _fetch_weather_met_norway(still_missing, now)  # raises on failure

    providers = set()
    for index, (lat, lng) in enumerate(coordinates):
        entry = _weather_cache[_cache_key(lat, lng)]
        if forecasts[index] is None:
            forecasts[index] = entry[1]
        providers.add(entry[2] if len(entry) > 2 else "Open-Meteo")
    global _last_weather_provider
    if providers == {"MET Norway"}:
        _last_weather_provider = "MET Norway (fallback)"
    elif "MET Norway" in providers:
        _last_weather_provider = "Open-Meteo + MET Norway (fallback)"
    else:
        _last_weather_provider = "Open-Meteo"
    return forecasts


def _fetch_weather_met_norway(missing, now):
    """Fallback weather via MET Norway (free, no key) into the shared cache.

    ``missing`` maps cache key -> (lat, lng). MET Norway's compact forecast
    has no separate snowfall amount, so precipitation at or below 0 C is
    counted as snow and above 0 C as rain (fallback-path approximation).
    """

    def fetch_one(item):
        key, (lat, lng) = item
        try:
            response = requests.get(
                MET_NORWAY_URL,
                params={"lat": f"{lat:.4f}", "lon": f"{lng:.4f}"},
                headers={"User-Agent": USER_AGENT},
                timeout=HTTP_TIMEOUT,
            )
            response.raise_for_status()
            series = (
                ((response.json() or {}).get("properties") or {}).get("timeseries") or []
            )
        except (requests.RequestException, ValueError) as exc:
            raise WeatherError("Weather service request failed.") from exc
        if not series:
            raise WeatherError("Weather service returned no hourly data.")

        times, wind, rain, snow = [], [], [], []
        for entry in series:
            data = entry.get("data") or {}
            instant = (data.get("instant") or {}).get("details") or {}
            next_hour = (data.get("next_1_hours") or {}).get("details") or {}
            precip_mm = float(next_hour.get("precipitation_amount") or 0.0)
            temp_c = instant.get("air_temperature")
            times.append(_parse_hour(entry["time"].replace("Z", "+00:00")))
            wind.append(float(instant.get("wind_speed") or 0.0) * MS_TO_MPH)
            precip_in = precip_mm * MM_TO_INCH
            if temp_c is not None and float(temp_c) <= 0:
                rain.append(0.0)
                snow.append(precip_in)
            else:
                rain.append(precip_in)
                snow.append(0.0)
        forecast = {"times": times, "wind_mph": wind, "rain_in_hr": rain, "snow_in_hr": snow}
        with _weather_cache_lock:
            _weather_cache[key] = (now, forecast, "MET Norway")

    with ThreadPoolExecutor(max_workers=8) as pool:
        futures = [pool.submit(fetch_one, item) for item in missing.items()]
        for future in futures:
            future.result()  # propagates WeatherError on failure


def _parse_hour(value):
    """Parse an Open-Meteo hourly timestamp (UTC, e.g. '2026-12-07T14:00')."""
    return datetime.fromisoformat(value).replace(tzinfo=timezone.utc)


def weather_at(forecast, moment):
    """Hourly values nearest to ``moment`` (clamped to the forecast range).

    A component the provider did not supply (missing series or a null at
    that hour) comes back as None, never 0.0 — downstream, missing data
    must classify as Unknown, not as calm weather.
    """
    times = forecast["times"]
    idx = min(range(len(times)), key=lambda i: abs((times[i] - moment).total_seconds()))

    def _value(series):
        if idx < len(series) and series[idx] is not None:
            return float(series[idx])
        return None

    return {
        "wind_mph": _value(forecast["wind_mph"]),
        "rain_in_hr": _value(forecast["rain_in_hr"]),
        "snow_in_hr": _value(forecast["snow_in_hr"]),
    }
