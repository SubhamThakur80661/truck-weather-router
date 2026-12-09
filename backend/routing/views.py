"""API views: POST /api/plan-route/ and GET /api/health/."""

import logging
from datetime import datetime, timedelta, timezone

from rest_framework import status
from rest_framework.decorators import api_view
from rest_framework.response import Response

from . import geo, risk, services
from .serializers import PlanRouteSerializer

logger = logging.getLogger(__name__)

SLIDER_HOURS = 49  # slider offsets 0..48 inclusive


@api_view(["GET"])
def health(request):
    return Response({"status": "ok"})


def _parse_departure(value):
    """Parse an ISO datetime; naive values are treated as UTC."""
    moment = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=timezone.utc)
    return moment.astimezone(timezone.utc)


def _iso(moment):
    return moment.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _round_or_none(value, digits):
    return None if value is None else round(value, digits)


@api_view(["POST"])
def plan_route(request):
    serializer = PlanRouteSerializer(data=request.data)
    serializer.is_valid(raise_exception=True)
    data = serializer.validated_data

    departure = _parse_departure(data["departure_datetime"])
    load_weight_lb = data["load_weight_lb"]
    interval_miles = data["sample_interval_miles"]

    try:
        origin = services.geocode(data["origin"])
        destination = services.geocode(data["destination"])
    except services.GeocodeError as exc:
        logger.warning("Geocoding failed for %r/%r: %s", data["origin"], data["destination"], exc)
        return Response({"error": str(exc)}, status=status.HTTP_400_BAD_REQUEST)

    try:
        raw_routes = services.get_routes(origin, destination)
    except services.RoutingError as exc:
        logger.warning("Routing failed (%s -> %s): %s", data["origin"], data["destination"], exc)
        return Response({"error": str(exc)}, status=status.HTTP_502_BAD_GATEWAY)

    # Build checkpoints for every route first so weather can be fetched for
    # all coordinates in a handful of batched calls.
    routes = []
    all_coordinates = []
    for index, raw in enumerate(raw_routes):
        checkpoints = geo.build_checkpoints(
            raw["geometry"],
            raw["distance_miles"],
            raw["duration_seconds"],
            departure,
            interval_miles,
        )
        routes.append(
            {
                "id": index + 1,
                "distance_miles": round(raw["distance_miles"], 1),
                "duration_seconds": int(round(raw["duration_seconds"])),
                "geometry": [
                    [round(lat, 5), round(lng, 5)]
                    for lat, lng in geo.simplify_geometry(raw["geometry"])
                ],
                "checkpoints": checkpoints,
            }
        )
        all_coordinates.extend((cp["lat"], cp["lng"]) for cp in checkpoints)

    try:
        forecasts = services.fetch_weather(all_coordinates)
    except services.WeatherError as exc:
        logger.warning(
            "Weather failed (%s -> %s, %d checkpoints): %s",
            data["origin"],
            data["destination"],
            len(all_coordinates),
            exc,
        )
        return Response({"error": str(exc)}, status=status.HTTP_502_BAD_GATEWAY)

    forecast_iter = iter(forecasts)
    for route in routes:
        for cp in route["checkpoints"]:
            forecast = next(forecast_iter)
            eta_weather = services.weather_at(forecast, cp["eta"])
            score = risk.checkpoint_risk(
                eta_weather["wind_mph"],
                eta_weather["rain_in_hr"],
                eta_weather["snow_in_hr"],
                load_weight_lb,
            )
            cp["eta_iso"] = _iso(cp.pop("eta"))
            # Missing forecast components stay null so the UI can show
            # "Unknown" instead of inventing calm weather.
            cp["wind_mph"] = _round_or_none(eta_weather["wind_mph"], 1)
            cp["rain_in_hr"] = _round_or_none(eta_weather["rain_in_hr"], 3)
            cp["snow_in_hr"] = _round_or_none(eta_weather["snow_in_hr"], 2)
            cp["risk_score"] = score
            cp["risk_level"] = risk.LEVEL_NAMES[score]
            # Weather + risk at departure+0h .. departure+48h for the
            # forecast slider. The slider re-renders weather values and
            # route aggregates from these, so scores alone are not enough:
            # the UI must never pair slider-hour risk with ETA weather.
            hourly_weather = []
            hourly_scores = []
            for offset in range(SLIDER_HOURS):
                weather = services.weather_at(
                    forecast, departure + timedelta(hours=offset)
                )
                hourly_weather.append(
                    {
                        "wind_mph": _round_or_none(weather["wind_mph"], 1),
                        "rain_in_hr": _round_or_none(weather["rain_in_hr"], 3),
                        "snow_in_hr": _round_or_none(weather["snow_in_hr"], 2),
                    }
                )
                hourly_scores.append(
                    risk.checkpoint_risk(
                        weather["wind_mph"],
                        weather["rain_in_hr"],
                        weather["snow_in_hr"],
                        load_weight_lb,
                    )
                )
            cp["hourly_weather"] = hourly_weather
            cp["hourly_risk_scores"] = hourly_scores
        route["summary"] = risk.summarise_route(
            route["checkpoints"], route["distance_miles"], route["duration_seconds"]
        )

    routes = risk.rank_routes(routes)

    notes = []
    if len(routes) < 3:
        notes.append(
            f"Only {len(routes)} distinct route(s) exist between these locations; "
            "showing all available options."
        )

    return Response(
        {
            "routes": routes,
            "meta": {
                "origin": origin,
                "destination": destination,
                "departure_datetime": _iso(departure),
                "load_weight_lb": load_weight_lb,
                "sample_interval_miles": interval_miles,
                "routes_returned": len(routes),
                "notes": notes,
                "forecast_fetched_at": _iso(datetime.now(timezone.utc)),
                "weather_provider": services.last_weather_provider(),
            },
        }
    )
