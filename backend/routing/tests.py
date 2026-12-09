"""Tests for risk rules, checkpoint sampling, recommendation and the API.

All external HTTP is mocked; no test touches the network.
"""

from datetime import datetime, timedelta, timezone
from unittest.mock import patch

from django.test import SimpleTestCase, TestCase
from rest_framework.test import APIClient

from . import geo, risk, services

LIGHT_LOAD = 20_000
HEAVY_LOAD = 35_000
VERY_HEAVY_LOAD = 45_000


class WindRiskTests(SimpleTestCase):
    def test_boundaries_light_load(self):
        cases = [
            (0, risk.LOW),
            (24.9, risk.LOW),
            (25, risk.MODERATE),
            (34.9, risk.MODERATE),
            (35, risk.HIGH),
            (44.9, risk.HIGH),
            (45, risk.SEVERE),
            (54.9, risk.SEVERE),
            (55, risk.NO_TRAVEL),
            (80, risk.NO_TRAVEL),
        ]
        for wind, expected in cases:
            with self.subTest(wind=wind):
                self.assertEqual(risk.wind_risk(wind, LIGHT_LOAD), expected)

    def test_load_escalation_45_to_54(self):
        # >30,000 lb in 45-54 mph wind -> No Travel; exactly 30,000 stays Severe.
        self.assertEqual(risk.wind_risk(50, 30_001), risk.NO_TRAVEL)
        self.assertEqual(risk.wind_risk(50, 30_000), risk.SEVERE)
        self.assertEqual(risk.wind_risk(45, HEAVY_LOAD), risk.NO_TRAVEL)

    def test_load_escalation_35_to_44(self):
        # >40,000 lb in 35-44 mph wind -> Severe; exactly 40,000 stays High.
        self.assertEqual(risk.wind_risk(40, 40_001), risk.SEVERE)
        self.assertEqual(risk.wind_risk(40, 40_000), risk.HIGH)
        self.assertEqual(risk.wind_risk(35, VERY_HEAVY_LOAD), risk.SEVERE)

    def test_no_travel_any_load_at_55(self):
        for load in (0, LIGHT_LOAD, HEAVY_LOAD, VERY_HEAVY_LOAD):
            self.assertEqual(risk.wind_risk(55, load), risk.NO_TRAVEL)

    def test_load_does_not_escalate_below_35(self):
        self.assertEqual(risk.wind_risk(30, VERY_HEAVY_LOAD), risk.MODERATE)
        self.assertEqual(risk.wind_risk(10, VERY_HEAVY_LOAD), risk.LOW)


class RainRiskTests(SimpleTestCase):
    def test_boundaries(self):
        cases = [
            (0.0, risk.LOW),
            (0.09, risk.LOW),
            (0.10, risk.MODERATE),
            (0.24, risk.MODERATE),
            (0.25, risk.HIGH),
            (0.49, risk.HIGH),
            (0.50, risk.SEVERE),
            (1.00, risk.SEVERE),
            (1.01, risk.NO_TRAVEL),
        ]
        for rain, expected in cases:
            with self.subTest(rain=rain):
                self.assertEqual(risk.rain_risk(rain), expected)


class SnowRiskTests(SimpleTestCase):
    def test_boundaries(self):
        cases = [
            (0.0, risk.LOW),
            (0.49, risk.LOW),
            (0.5, risk.MODERATE),
            (0.99, risk.MODERATE),
            (1.0, risk.HIGH),
            (1.99, risk.HIGH),
            (2.0, risk.SEVERE),
            (3.0, risk.SEVERE),
            (3.01, risk.NO_TRAVEL),
        ]
        for snow, expected in cases:
            with self.subTest(snow=snow):
                self.assertEqual(risk.snow_risk(snow), expected)


class CheckpointRiskTests(SimpleTestCase):
    def test_worst_component_wins(self):
        # Calm wind, severe rain, moderate snow -> Severe.
        self.assertEqual(
            risk.checkpoint_risk(10, 0.7, 0.8, LIGHT_LOAD), risk.SEVERE
        )
        # No-travel snow dominates everything.
        self.assertEqual(
            risk.checkpoint_risk(10, 0.0, 3.5, LIGHT_LOAD), risk.NO_TRAVEL
        )

    def test_load_adjustment_flows_into_checkpoint(self):
        # 50 mph wind with a 35,000 lb load -> No Travel even if dry.
        self.assertEqual(
            risk.checkpoint_risk(50, 0.0, 0.0, HEAVY_LOAD), risk.NO_TRAVEL
        )
        self.assertEqual(
            risk.checkpoint_risk(50, 0.0, 0.0, LIGHT_LOAD), risk.SEVERE
        )


def _route(severe, high, avg, duration, distance=500.0):
    return {
        "summary": {
            "severe_miles": severe,
            "high_miles": high,
            "avg_risk": avg,
            "duration_seconds": duration,
            "distance_miles": distance,
        }
    }


class RecommendationTests(SimpleTestCase):
    def test_severe_miles_dominate(self):
        slow_safe = _route(severe=0.0, high=50.0, avg=2.0, duration=40_000)
        fast_risky = _route(severe=10.0, high=0.0, avg=1.2, duration=30_000)
        ordered = risk.rank_routes([fast_risky, slow_safe])
        self.assertIs(ordered[0], slow_safe)
        self.assertTrue(slow_safe["recommended"])
        self.assertIn("severe-risk miles", slow_safe["recommendation_reason"])

    def test_high_miles_break_severe_tie(self):
        a = _route(severe=5.0, high=20.0, avg=1.5, duration=30_000)
        b = _route(severe=5.0, high=5.0, avg=2.5, duration=40_000)
        ordered = risk.rank_routes([a, b])
        self.assertIs(ordered[0], b)

    def test_avg_risk_breaks_high_tie(self):
        a = _route(severe=5.0, high=5.0, avg=2.0, duration=30_000)
        b = _route(severe=5.0, high=5.0, avg=1.4, duration=40_000)
        ordered = risk.rank_routes([a, b])
        self.assertIs(ordered[0], b)

    def test_duration_breaks_avg_tie(self):
        a = _route(severe=5.0, high=5.0, avg=1.4, duration=40_000)
        b = _route(severe=5.0, high=5.0, avg=1.4, duration=30_000)
        ordered = risk.rank_routes([a, b])
        self.assertIs(ordered[0], b)
        self.assertIn("shortest travel time", b["recommendation_reason"])

    def test_single_route_reason(self):
        only = _route(severe=0.0, high=0.0, avg=1.0, duration=3600)
        ordered = risk.rank_routes([only])
        self.assertTrue(ordered[0]["recommended"])
        self.assertIn("Only route", ordered[0]["recommendation_reason"])


class SummaryTests(SimpleTestCase):
    def test_segment_miles_and_weighted_average(self):
        checkpoints = [
            {"distance_miles": 0.0, "risk_score": risk.LOW},
            {"distance_miles": 25.0, "risk_score": risk.SEVERE},
            {"distance_miles": 50.0, "risk_score": risk.HIGH},
            {"distance_miles": 75.0, "risk_score": risk.LOW},
        ]
        summary = risk.summarise_route(checkpoints, 75.0, 5400)
        # Segments inherit the starting checkpoint's risk:
        # 0-25 Low, 25-50 Severe, 50-75 High.
        self.assertEqual(summary["severe_miles"], 25.0)
        self.assertEqual(summary["high_miles"], 25.0)
        self.assertEqual(summary["miles_by_level"]["Low"], 25.0)
        self.assertAlmostEqual(summary["avg_risk"], (1 + 4 + 3) / 3, places=2)
        self.assertEqual(summary["max_risk_level"], "Severe")
        self.assertEqual(summary["counts_by_level"]["Low"], 2)

    def test_no_travel_counts_as_severe_miles(self):
        checkpoints = [
            {"distance_miles": 0.0, "risk_score": risk.NO_TRAVEL},
            {"distance_miles": 10.0, "risk_score": risk.LOW},
        ]
        summary = risk.summarise_route(checkpoints, 10.0, 900)
        self.assertEqual(summary["severe_miles"], 10.0)
        self.assertEqual(summary["max_risk_level"], "No Travel")


class CheckpointSamplingTests(SimpleTestCase):
    def setUp(self):
        # Straight eastbound line along the equator: 0 -> 4 degrees longitude.
        self.geometry = [[0.0, lng / 10.0] for lng in range(0, 41)]
        self.total_miles = geo.cumulative_distances(self.geometry)[-1]
        self.departure = datetime(2026, 12, 7, 8, 0, tzinfo=timezone.utc)

    def test_spacing_and_endpoints(self):
        checkpoints = geo.build_checkpoints(
            self.geometry, self.total_miles, 36_000, self.departure, 25
        )
        self.assertEqual(checkpoints[0]["distance_miles"], 0.0)
        self.assertAlmostEqual(checkpoints[-1]["distance_miles"], self.total_miles, places=1)
        for first, second in zip(checkpoints, checkpoints[1:-1]):
            self.assertAlmostEqual(
                second["distance_miles"] - first["distance_miles"], 25.0, places=1
            )
        # Interpolated positions must lie on the line (lat 0, lng increasing).
        lngs = [cp["lng"] for cp in checkpoints]
        self.assertEqual(lngs, sorted(lngs))
        self.assertTrue(all(abs(cp["lat"]) < 1e-6 for cp in checkpoints))

    def test_eta_is_proportional_to_distance(self):
        checkpoints = geo.build_checkpoints(
            self.geometry, self.total_miles, 36_000, self.departure, 10
        )
        self.assertEqual(checkpoints[0]["eta"], self.departure)
        self.assertEqual(checkpoints[-1]["eta"], self.departure + timedelta(seconds=36_000))
        mid = checkpoints[len(checkpoints) // 2]
        expected = self.departure + timedelta(
            seconds=36_000 * mid["distance_miles"] / self.total_miles
        )
        self.assertAlmostEqual(
            (mid["eta"] - expected).total_seconds(), 0, delta=2
        )

    def test_interval_choices_change_count(self):
        counts = {
            interval: len(
                geo.build_checkpoints(
                    self.geometry, self.total_miles, 3600, self.departure, interval
                )
            )
            for interval in (10, 25, 50)
        }
        self.assertGreater(counts[10], counts[25])
        self.assertGreater(counts[25], counts[50])


class WeatherParsingTests(SimpleTestCase):
    def _forecast(self):
        base = datetime(2026, 12, 7, 0, 0, tzinfo=timezone.utc)
        return {
            "times": [base + timedelta(hours=h) for h in range(72)],
            "wind_mph": [float(h) for h in range(72)],
            "rain_in_hr": [0.0] * 72,
            "snow_in_hr": [0.0] * 72,
        }

    def test_nearest_hour_selection(self):
        forecast = self._forecast()
        moment = datetime(2026, 12, 7, 5, 20, tzinfo=timezone.utc)
        self.assertEqual(services.weather_at(forecast, moment)["wind_mph"], 5.0)
        moment = datetime(2026, 12, 7, 5, 40, tzinfo=timezone.utc)
        self.assertEqual(services.weather_at(forecast, moment)["wind_mph"], 6.0)

    def test_clamps_beyond_forecast_range(self):
        forecast = self._forecast()
        moment = datetime(2026, 12, 20, 0, 0, tzinfo=timezone.utc)
        self.assertEqual(services.weather_at(forecast, moment)["wind_mph"], 71.0)


def _fake_route(distance_miles, duration_seconds, lat_offset=0.0):
    geometry = [
        [32.78 + lat_offset, -96.80],
        [36.0 + lat_offset, -94.0],
        [39.0 + lat_offset, -90.5],
        [41.88 + lat_offset, -87.63],
    ]
    return {
        "distance_miles": distance_miles,
        "duration_seconds": duration_seconds,
        "geometry": geometry,
    }


def _fake_forecasts(coordinates):
    base = datetime(2026, 12, 7, 0, 0, tzinfo=timezone.utc)
    return [
        {
            "times": [base + timedelta(hours=h) for h in range(168)],
            "wind_mph": [12.0] * 168,
            "rain_in_hr": [0.05] * 168,
            "snow_in_hr": [0.0] * 168,
        }
        for _ in coordinates
    ]


class PlanRouteApiTests(TestCase):
    def setUp(self):
        self.client = APIClient()
        self.payload = {
            "origin": "Dallas, TX",
            "destination": "Chicago, IL",
            "departure_datetime": "2026-12-07T08:00:00Z",
            "load_weight_lb": 35000,
            "sample_interval_miles": 25,
        }

    def _geocode_side_effect(self, query):
        if "Dallas" in query:
            return {"name": "Dallas, Texas", "lat": 32.78, "lng": -96.80}
        return {"name": "Chicago, Illinois", "lat": 41.88, "lng": -87.63}

    @patch("routing.services.fetch_weather", side_effect=_fake_forecasts)
    @patch("routing.services.get_routes")
    @patch("routing.services.geocode")
    def test_happy_path_three_routes(self, mock_geocode, mock_routes, mock_weather):
        mock_geocode.side_effect = self._geocode_side_effect
        mock_routes.return_value = [
            _fake_route(925.0, 48_600),
            _fake_route(960.0, 50_400, lat_offset=0.4),
            _fake_route(990.0, 52_200, lat_offset=-0.4),
        ]
        response = self.client.post("/api/plan-route/", self.payload, format="json")
        self.assertEqual(response.status_code, 200)

        data = response.json()
        self.assertEqual(len(data["routes"]), 3)
        self.assertEqual(data["meta"]["routes_returned"], 3)

        recommended = [r for r in data["routes"] if r["recommended"]]
        self.assertEqual(len(recommended), 1)
        self.assertIs(data["routes"][0], recommended[0])
        self.assertTrue(recommended[0]["recommendation_reason"])

        for route in data["routes"]:
            checkpoints = route["checkpoints"]
            self.assertGreater(len(checkpoints), 5)
            self.assertEqual(checkpoints[0]["distance_miles"], 0.0)
            etas = [cp["eta_iso"] for cp in checkpoints]
            self.assertEqual(etas, sorted(etas))
            for cp in checkpoints:
                self.assertEqual(len(cp["hourly_risk_scores"]), 49)
                self.assertIn(cp["risk_level"], risk.LEVEL_NAMES.values())
            summary = route["summary"]
            self.assertEqual(summary["checkpoint_count"], len(checkpoints))
            self.assertIn("severe_miles", summary)
            self.assertIn("high_miles", summary)

    @patch("routing.services.fetch_weather")
    @patch("routing.services.get_routes")
    @patch("routing.services.geocode")
    def test_hourly_weather_matches_hourly_risk_scores(
        self, mock_geocode, mock_routes, mock_weather
    ):
        """Slider contract: hourly weather values back the hourly scores.

        The forecast slider re-renders weather columns and route aggregates
        per hour, so each checkpoint must carry the weather behind every
        hourly score — and that weather must actually vary by hour.
        """
        mock_geocode.side_effect = self._geocode_side_effect
        mock_routes.return_value = [_fake_route(925.0, 48_600)]

        def ramp_forecasts(coordinates):
            base = datetime(2026, 12, 7, 0, 0, tzinfo=timezone.utc)
            return [
                {
                    "times": [base + timedelta(hours=h) for h in range(168)],
                    # Wind ramps 5 -> 55 mph over the first 50 hours, then calm.
                    "wind_mph": [5.0 + h if h < 50 else 5.0 for h in range(168)],
                    "rain_in_hr": [0.0] * 168,
                    "snow_in_hr": [0.0] * 168,
                }
                for _ in coordinates
            ]

        mock_weather.side_effect = ramp_forecasts
        response = self.client.post("/api/plan-route/", self.payload, format="json")
        self.assertEqual(response.status_code, 200)

        for route in response.json()["routes"]:
            for cp in route["checkpoints"]:
                self.assertEqual(len(cp["hourly_weather"]), 49)
                self.assertEqual(len(cp["hourly_risk_scores"]), 49)
                for hour, (weather, score) in enumerate(
                    zip(cp["hourly_weather"], cp["hourly_risk_scores"])
                ):
                    self.assertEqual(
                        risk.checkpoint_risk(
                            weather["wind_mph"],
                            weather["rain_in_hr"],
                            weather["snow_in_hr"],
                            self.payload["load_weight_lb"],
                        ),
                        score,
                        f"hour {hour} weather/score mismatch",
                    )
                # Departure is 08:00Z; +24h wind (37 mph) must differ from
                # the calm departure-hour wind (13 mph).
                self.assertNotEqual(
                    cp["hourly_weather"][0]["wind_mph"],
                    cp["hourly_weather"][24]["wind_mph"],
                )
                self.assertGreater(cp["hourly_risk_scores"][24], cp["hourly_risk_scores"][0])

    @patch("routing.services.fetch_weather")
    @patch("routing.services.get_routes")
    @patch("routing.services.geocode")
    def test_missing_forecast_values_surface_as_unknown(
        self, mock_geocode, mock_routes, mock_weather
    ):
        """Provider nulls must reach the client as Unknown, not calm Low."""
        mock_geocode.side_effect = self._geocode_side_effect
        mock_routes.return_value = [_fake_route(925.0, 48_600)]

        def null_forecasts(coordinates):
            base = datetime(2026, 12, 7, 0, 0, tzinfo=timezone.utc)
            return [
                {
                    "times": [base + timedelta(hours=h) for h in range(168)],
                    "wind_mph": [None] * 168,
                    "rain_in_hr": [0.0] * 168,
                    "snow_in_hr": [0.0] * 168,
                }
                for _ in coordinates
            ]

        mock_weather.side_effect = null_forecasts
        response = self.client.post("/api/plan-route/", self.payload, format="json")
        self.assertEqual(response.status_code, 200)

        data = response.json()
        self.assertIn("forecast_fetched_at", data["meta"])
        self.assertIn("weather_provider", data["meta"])
        for route in data["routes"]:
            self.assertEqual(route["summary"]["max_risk_level"], "Unknown")
            self.assertGreater(route["summary"]["unknown_miles"], 0)
            for cp in route["checkpoints"]:
                self.assertIsNone(cp["wind_mph"])
                self.assertEqual(cp["risk_level"], "Unknown")
                self.assertEqual(cp["risk_score"], risk.UNKNOWN)

    @patch("routing.services.geocode", side_effect=services.GeocodeError("not found"))
    def test_geocode_failure_is_400(self, mock_geocode):
        response = self.client.post("/api/plan-route/", self.payload, format="json")
        self.assertEqual(response.status_code, 400)
        self.assertIn("error", response.json())

    @patch("routing.services.get_routes", side_effect=services.RoutingError("down"))
    @patch("routing.services.geocode")
    def test_routing_failure_is_502(self, mock_geocode, mock_routes):
        mock_geocode.side_effect = self._geocode_side_effect
        response = self.client.post("/api/plan-route/", self.payload, format="json")
        self.assertEqual(response.status_code, 502)

    def test_invalid_interval_is_400(self):
        payload = dict(self.payload, sample_interval_miles=15)
        response = self.client.post("/api/plan-route/", payload, format="json")
        self.assertEqual(response.status_code, 400)

    def test_health(self):
        response = self.client.get("/api/health/")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), {"status": "ok"})


class AuditBoundaryTests(SimpleTestCase):
    """Exact boundary cases from the assignment risk table (audit §7D).

    Wind: Low <25 | Moderate 25-34 | High 35-44 | Severe 45-54 | No Travel >=55
    Rain: No Travel >1.00 in/hr. Snow: No Travel >3.00 in/hr.
    Load: 45-54 mph + >30,000 lb -> No Travel; 35-44 mph + >40,000 lb -> Severe.
    """

    def test_wind_55_no_travel_any_load(self):
        for load in (0, 20_000, 30_000, 45_000):
            self.assertEqual(risk.wind_risk(55, load), risk.NO_TRAVEL)

    def test_wind_45_load_31000_no_travel(self):
        self.assertEqual(risk.wind_risk(45, 31_000), risk.NO_TRAVEL)

    def test_wind_45_load_30000_severe(self):
        # Exactly 30,000 lb is not ">30,000", so it stays Severe.
        self.assertEqual(risk.wind_risk(45, 30_000), risk.SEVERE)

    def test_wind_35_load_40001_severe(self):
        self.assertEqual(risk.wind_risk(35, 40_001), risk.SEVERE)

    def test_wind_35_load_40000_high(self):
        # Exactly 40,000 lb is not ">40,000", so it stays High.
        self.assertEqual(risk.wind_risk(35, 40_000), risk.HIGH)

    def test_rain_above_1_no_travel_at_1_severe(self):
        self.assertEqual(risk.rain_risk(1.01), risk.NO_TRAVEL)
        self.assertEqual(risk.rain_risk(1.00), risk.SEVERE)

    def test_snow_above_3_no_travel_at_3_severe(self):
        self.assertEqual(risk.snow_risk(3.01), risk.NO_TRAVEL)
        self.assertEqual(risk.snow_risk(3.00), risk.SEVERE)

    def test_checkpoint_level_boundaries_combine(self):
        # 45 mph + 31,000 lb dominates even with dry, snow-free weather.
        self.assertEqual(risk.checkpoint_risk(45, 0.0, 0.0, 31_000), risk.NO_TRAVEL)
        self.assertEqual(risk.checkpoint_risk(35, 0.0, 0.0, 40_001), risk.SEVERE)
        self.assertEqual(risk.checkpoint_risk(35, 0.0, 0.0, 40_000), risk.HIGH)


class MissingForecastTests(SimpleTestCase):
    """Missing forecast data must classify as Unknown, never Low."""

    def test_missing_component_is_unknown(self):
        self.assertEqual(risk.checkpoint_risk(None, 0.0, 0.0, LIGHT_LOAD), risk.UNKNOWN)
        self.assertEqual(risk.checkpoint_risk(10, None, 0.0, LIGHT_LOAD), risk.UNKNOWN)
        self.assertEqual(risk.checkpoint_risk(10, 0.0, None, LIGHT_LOAD), risk.UNKNOWN)

    def test_weather_at_returns_none_for_missing_series(self):
        base = datetime(2026, 12, 7, 0, 0, tzinfo=timezone.utc)
        forecast = {
            "times": [base + timedelta(hours=h) for h in range(24)],
            "wind_mph": [None] * 24,
            "rain_in_hr": [0.0] * 24,
            "snow_in_hr": [],
        }
        weather = services.weather_at(forecast, base + timedelta(hours=3))
        self.assertIsNone(weather["wind_mph"])
        self.assertIsNone(weather["snow_in_hr"])
        self.assertEqual(
            risk.checkpoint_risk(
                weather["wind_mph"], weather["rain_in_hr"], weather["snow_in_hr"], LIGHT_LOAD
            ),
            risk.UNKNOWN,
        )

    def test_summary_excludes_unknown_from_average(self):
        checkpoints = [
            {"distance_miles": 0.0, "risk_score": risk.LOW},
            {"distance_miles": 25.0, "risk_score": risk.UNKNOWN},
            {"distance_miles": 50.0, "risk_score": risk.LOW},
        ]
        summary = risk.summarise_route(checkpoints, 50.0, 3600)
        self.assertEqual(summary["unknown_miles"], 25.0)
        self.assertEqual(summary["avg_risk"], 1.0)  # known miles only
        self.assertEqual(summary["max_risk_level"], "Low")
        # Ranking average counts unknown as High: (1*25 + 3*25) / 50 = 2.0.
        self.assertEqual(summary["ranking_avg_risk"], 2.0)
        self.assertEqual(summary["elevated_pct"], 0.0)

    def test_all_unknown_route_loses_to_known_low_route(self):
        unknown_route = {
            "summary": risk.summarise_route(
                [
                    {"distance_miles": 0.0, "risk_score": risk.UNKNOWN},
                    {"distance_miles": 50.0, "risk_score": risk.UNKNOWN},
                ],
                50.0,
                3600,
            )
        }
        low_route = {
            "summary": risk.summarise_route(
                [
                    {"distance_miles": 0.0, "risk_score": risk.LOW},
                    {"distance_miles": 50.0, "risk_score": risk.LOW},
                ],
                50.0,
                7200,  # slower, but its weather is actually known
            )
        }
        ordered = risk.rank_routes([unknown_route, low_route])
        self.assertIs(ordered[0], low_route)
        self.assertEqual(unknown_route["summary"]["max_risk_level"], "Unknown")

    def test_elevated_pct_counts_moderate_and_worse(self):
        checkpoints = [
            {"distance_miles": 0.0, "risk_score": risk.MODERATE},
            {"distance_miles": 25.0, "risk_score": risk.LOW},
            {"distance_miles": 50.0, "risk_score": risk.SEVERE},
            {"distance_miles": 100.0, "risk_score": risk.LOW},
        ]
        summary = risk.summarise_route(checkpoints, 100.0, 7200)
        # Segments: 25 Moderate + 25 Low + 50 Severe -> 75% elevated.
        self.assertEqual(summary["elevated_pct"], 75.0)


class ProviderFallbackTests(SimpleTestCase):
    """Free public endpoints rate-limit shared IPs; fallbacks must engage."""

    def test_polyline6_decode(self):
        # (38.5, -120.2) encoded with the standard algorithm at precision 6.
        points = services._decode_polyline6("_izlhA~rlgdF")
        self.assertEqual(len(points), 1)
        self.assertAlmostEqual(points[0][0], 38.5, places=5)
        self.assertAlmostEqual(points[0][1], -120.2, places=5)

    def test_valhalla_fallback_when_osrm_fails(self):
        origin = {"name": "A", "lat": 32.78, "lng": -96.80}
        destination = {"name": "B", "lat": 41.88, "lng": -87.62}
        fake = [
            {"distance_miles": 960.0, "duration_seconds": 60000, "geometry": [[32.78, -96.80], [41.88, -87.62]]},
            {"distance_miles": 990.0, "duration_seconds": 62000, "geometry": [[32.78, -96.80], [41.88, -87.62]]},
        ]
        with patch.object(services, "_osrm_request", side_effect=services.RoutingError("429")), patch.object(
            services, "_valhalla_routes", return_value=fake
        ):
            routes = services.get_routes(origin, destination)
        self.assertEqual(len(routes), 2)
        self.assertEqual(routes[0]["distance_miles"], 960.0)

    def test_photon_fallback_when_nominatim_unavailable(self):
        services._geocode_cache.pop("fallback town", None)
        with patch.object(
            services, "_nominatim_place", side_effect=services._ServiceUnavailable("403")
        ), patch.object(
            services,
            "_photon_place",
            return_value={"name": "Fallback Town", "lat": 1.0, "lng": 2.0},
        ):
            place = services.geocode("Fallback Town")
        self.assertEqual(place["name"], "Fallback Town")
        services._geocode_cache.pop("fallback town", None)


class MetNorwayFallbackTests(SimpleTestCase):
    def test_met_norway_parsing_and_snow_split(self):
        payload = {
            "properties": {
                "timeseries": [
                    {
                        "time": "2026-12-07T12:00:00Z",
                        "data": {
                            "instant": {"details": {"wind_speed": 10.0, "air_temperature": -2.0}},
                            "next_1_hours": {"details": {"precipitation_amount": 25.4}},
                        },
                    },
                    {
                        "time": "2026-12-07T13:00:00Z",
                        "data": {
                            "instant": {"details": {"wind_speed": 5.0, "air_temperature": 8.0}},
                            "next_1_hours": {"details": {"precipitation_amount": 12.7}},
                        },
                    },
                ]
            }
        }

        class FakeResponse:
            status_code = 200

            def raise_for_status(self):
                pass

            def json(self):
                return payload

        services._weather_cache.pop((10.0, 20.0), None)
        with patch("routing.services.requests.get", return_value=FakeResponse()):
            services._fetch_weather_met_norway({(10.0, 20.0): (10.0, 20.0)}, now=0.0)
        forecast = services._weather_cache[(10.0, 20.0)][1]
        self.assertAlmostEqual(forecast["wind_mph"][0], 22.3694, places=3)
        self.assertAlmostEqual(forecast["snow_in_hr"][0], 1.0, places=3)  # -2 C -> snow
        self.assertEqual(forecast["rain_in_hr"][0], 0.0)
        self.assertAlmostEqual(forecast["rain_in_hr"][1], 0.5, places=3)  # 8 C -> rain
        services._weather_cache.pop((10.0, 20.0), None)
