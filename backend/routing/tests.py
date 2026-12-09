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


def _route(severe, high, avg, duration, distance=500.0, no_travel=0.0):
    return {
        "summary": {
            "no_travel_miles": no_travel,
            "severe_miles": severe,
            "high_miles": high,
            "avg_risk": avg,
            "ranking_avg_risk": avg,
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
        self.assertEqual(slow_safe["reason_codes"], ["FEWEST_SEVERE_MILES"])

    def test_no_travel_veto_beats_speed(self):
        # Faster route with No Travel miles loses to a slower clean route.
        fast_nt = _route(severe=0.0, high=0.0, avg=1.2, duration=30_000, no_travel=10.0)
        slow_clean = _route(severe=0.0, high=0.0, avg=1.5, duration=40_000, no_travel=0.0)
        ordered = risk.rank_routes([fast_nt, slow_clean])
        self.assertIs(ordered[0], slow_clean)
        self.assertTrue(slow_clean["recommended"])
        self.assertEqual(slow_clean["reason_codes"], ["NO_TRAVEL_VETO"])
        self.assertIn("No Travel", slow_clean["recommendation_reason"])
        self.assertIn("vetoed first", slow_clean["recommendation_reason"])

    def test_all_no_travel_fewest_wins_least_bad(self):
        # Every route has No Travel exposure: fewer NT miles wins and is
        # still flagged recommended (least-bad); the warning banner is
        # the frontend's job.
        worse = _route(severe=0.0, high=0.0, avg=2.0, duration=30_000, no_travel=25.0)
        least_bad = _route(severe=5.0, high=0.0, avg=2.5, duration=40_000, no_travel=5.0)
        ordered = risk.rank_routes([worse, least_bad])
        self.assertIs(ordered[0], least_bad)
        self.assertTrue(least_bad["recommended"])
        self.assertEqual(least_bad["reason_codes"], ["NO_TRAVEL_VETO"])
        self.assertIn("No Travel", least_bad["recommendation_reason"])

    def test_no_travel_veto_beats_severe_count(self):
        # Severe tier excludes No Travel: A has more Severe miles but no
        # No Travel, B has zero Severe but 5 No Travel miles -> A wins.
        a = _route(severe=20.0, high=0.0, avg=2.0, duration=40_000, no_travel=0.0)
        b = _route(severe=0.0, high=0.0, avg=1.5, duration=30_000, no_travel=5.0)
        ordered = risk.rank_routes([b, a])
        self.assertIs(ordered[0], a)
        self.assertEqual(a["reason_codes"], ["NO_TRAVEL_VETO"])

    def test_high_miles_break_severe_tie(self):
        a = _route(severe=5.0, high=20.0, avg=1.5, duration=30_000)
        b = _route(severe=5.0, high=5.0, avg=2.5, duration=40_000)
        ordered = risk.rank_routes([a, b])
        self.assertIs(ordered[0], b)
        self.assertEqual(b["reason_codes"], ["FEWEST_HIGH_MILES"])

    def test_avg_risk_breaks_high_tie(self):
        a = _route(severe=5.0, high=5.0, avg=2.0, duration=30_000)
        b = _route(severe=5.0, high=5.0, avg=1.4, duration=40_000)
        ordered = risk.rank_routes([a, b])
        self.assertIs(ordered[0], b)
        self.assertEqual(b["reason_codes"], ["LOWEST_AVERAGE_RISK"])

    def test_duration_breaks_avg_tie(self):
        a = _route(severe=5.0, high=5.0, avg=1.4, duration=40_000)
        b = _route(severe=5.0, high=5.0, avg=1.4, duration=30_000)
        ordered = risk.rank_routes([a, b])
        self.assertIs(ordered[0], b)
        self.assertIn("shortest travel time", b["recommendation_reason"])
        self.assertEqual(b["reason_codes"], ["SHORTEST_TRAVEL_TIME"])

    def test_single_route_reason(self):
        only = _route(severe=0.0, high=0.0, avg=1.0, duration=3600)
        ordered = risk.rank_routes([only])
        self.assertTrue(ordered[0]["recommended"])
        self.assertIn("Only route", ordered[0]["recommendation_reason"])
        self.assertEqual(ordered[0]["reason_codes"], ["ONLY_ROUTE"])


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

    def test_no_travel_counts_separately_from_severe_miles(self):
        # No Travel miles are their own tier: they no longer inflate
        # severe_miles, which counts exactly Severe (score 4) only.
        checkpoints = [
            {"distance_miles": 0.0, "risk_score": risk.NO_TRAVEL},
            {"distance_miles": 10.0, "risk_score": risk.LOW},
        ]
        summary = risk.summarise_route(checkpoints, 10.0, 900)
        self.assertEqual(summary["no_travel_miles"], 10.0)
        self.assertEqual(summary["severe_miles"], 0.0)
        self.assertEqual(summary["max_risk_level"], "No Travel")

    def test_risk_miles_hand_example_and_segment_integrity(self):
        # Hand-computed: segments inherit the starting checkpoint's risk.
        # 0-10 Low, 10-30 Severe (20 mi), 30-40 No Travel (10 mi),
        # 40-50 High (10 mi); the last checkpoint starts no segment.
        checkpoints = [
            {"distance_miles": 0.0, "risk_score": risk.LOW},
            {"distance_miles": 10.0, "risk_score": risk.SEVERE},
            {"distance_miles": 30.0, "risk_score": risk.NO_TRAVEL},
            {"distance_miles": 40.0, "risk_score": risk.HIGH},
            {"distance_miles": 50.0, "risk_score": risk.LOW},
        ]
        summary = risk.summarise_route(checkpoints, 50.0, 5400)
        self.assertEqual(summary["severe_miles"], 20.0)
        self.assertEqual(summary["no_travel_miles"], 10.0)
        self.assertEqual(summary["high_miles"], 10.0)
        self.assertEqual(summary["coverage_pct"], 100.0)
        self.assertEqual(summary["unknown_miles"], 0.0)
        # No double-counting: segment miles sum to the last checkpoint's
        # distance exactly.
        self.assertAlmostEqual(
            sum(summary["miles_by_level"].values()), 50.0, places=1
        )
        self.assertEqual(summary["miles_by_level"]["Severe"], 20.0)
        self.assertEqual(summary["miles_by_level"]["No Travel"], 10.0)
        self.assertEqual(summary["miles_by_level"]["High"], 10.0)
        self.assertEqual(summary["miles_by_level"]["Low"], 10.0)

    def test_coverage_pct_with_unknown_segment(self):
        # 0-10 Low (known), 10-30 Unknown: coverage 10/30 = 33.3%, and
        # Unknown miles stay out of the displayed average.
        checkpoints = [
            {"distance_miles": 0.0, "risk_score": risk.LOW},
            {"distance_miles": 10.0, "risk_score": risk.UNKNOWN},
            {"distance_miles": 30.0, "risk_score": risk.LOW},
        ]
        summary = risk.summarise_route(checkpoints, 30.0, 2700)
        self.assertEqual(summary["unknown_miles"], 20.0)
        self.assertEqual(summary["coverage_pct"], 33.3)
        self.assertLess(summary["coverage_pct"], 100.0)
        self.assertEqual(summary["avg_risk"], 1.0)  # known miles only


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

    def test_two_speed_time_profile_shifts_etas(self):
        # 100-mile straight route: first 50 mi slow (3600s), second 50 mi
        # fast (1800s). Checkpoint at 25 mi -> 1800s, at 75 mi -> 4500s.
        # Time gaps are non-uniform: 25->50 mi takes 1800s, 50->75 takes
        # 900s. (Constant speed would give 1350s / 4050s instead.)
        miles_per_degree = geo.cumulative_distances([[0.0, 0.0], [0.0, 1.0]])[-1]
        geometry = [
            [0.0, (100.0 / miles_per_degree) * i / 50] for i in range(51)
        ]
        checkpoints = geo.build_checkpoints(
            geometry,
            100.0,
            5400,
            self.departure,
            25,
            time_profile=[[0, 0], [50, 3600], [100, 5400]],
        )
        by_distance = {cp["distance_miles"]: cp for cp in checkpoints}
        self.assertEqual(by_distance[0.0]["eta_offset_seconds"], 0)
        self.assertEqual(by_distance[25.0]["eta_offset_seconds"], 1800)
        self.assertEqual(by_distance[50.0]["eta_offset_seconds"], 3600)
        self.assertEqual(by_distance[75.0]["eta_offset_seconds"], 4500)
        self.assertEqual(by_distance[100.0]["eta_offset_seconds"], 5400)
        gap_slow = (
            by_distance[50.0]["eta_offset_seconds"]
            - by_distance[25.0]["eta_offset_seconds"]
        )
        gap_fast = (
            by_distance[75.0]["eta_offset_seconds"]
            - by_distance[50.0]["eta_offset_seconds"]
        )
        self.assertEqual(gap_slow, 1800)
        self.assertEqual(gap_fast, 900)
        self.assertNotEqual(gap_slow, gap_fast)
        offsets = [cp["eta_offset_seconds"] for cp in checkpoints]
        self.assertEqual(offsets, sorted(offsets))  # monotonic
        for cp in checkpoints:
            self.assertEqual(
                cp["eta"], self.departure + timedelta(seconds=cp["eta_offset_seconds"])
            )

    def test_degenerate_time_profile_falls_back_to_constant_speed(self):
        checkpoints = geo.build_checkpoints(
            self.geometry,
            self.total_miles,
            36_000,
            self.departure,
            25,
            time_profile=[[0, 0], [10, 500], [5, 900]],  # non-monotonic
        )
        mid = checkpoints[len(checkpoints) // 2]
        expected = round(36_000 * mid["distance_miles"] / self.total_miles)
        self.assertAlmostEqual(mid["eta_offset_seconds"], expected, delta=2)

    def test_eta_offset_seconds_constant_speed(self):
        checkpoints = geo.build_checkpoints(
            self.geometry, self.total_miles, 36_000, self.departure, 25
        )
        self.assertEqual(checkpoints[0]["eta_offset_seconds"], 0)
        self.assertEqual(checkpoints[-1]["eta_offset_seconds"], 36_000)
        offsets = [cp["eta_offset_seconds"] for cp in checkpoints]
        self.assertEqual(offsets, sorted(offsets))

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


class OverlapFilterTests(SimpleTestCase):
    """Distinct-route filtering by geometry overlap (no network)."""

    def _straight(self, lat=0.0):
        return [[lat, lng / 10.0] for lng in range(0, 41)]  # 0 -> 4 deg east

    def _route_dict(self, geometry, distance=276.0, duration=14_400):
        return {
            "distance_miles": distance,
            "duration_seconds": duration,
            "geometry": geometry,
        }

    def test_identical_geometries_are_duplicates(self):
        existing = self._route_dict(self._straight())
        # Totals differ by >2%, so only the overlap signal can fire.
        candidate = self._route_dict(self._straight(), distance=320.0, duration=18_000)
        self.assertGreater(services.overlap_ratio(candidate, existing), 0.80)
        self.assertTrue(services._is_duplicate(candidate, [existing]))

    def test_one_degree_offset_is_distinct(self):
        existing = self._route_dict(self._straight(lat=0.0))
        candidate = self._route_dict(self._straight(lat=1.0), distance=320.0, duration=18_000)
        self.assertLess(services.overlap_ratio(candidate, existing), 0.80)
        self.assertFalse(services._is_duplicate(candidate, [existing]))

    def test_shared_first_half_then_diverging_is_partial_overlap(self):
        existing = self._route_dict(self._straight())
        diverging = [[0.0, lng / 10.0] for lng in range(0, 21)]  # shared 0 -> 2 deg
        diverging += [
            [(lng - 20) / 10.0, lng / 10.0] for lng in range(21, 41)
        ]  # climbs to lat 2.0 by lng 4.0
        candidate = self._route_dict(diverging, distance=340.0, duration=19_000)
        ratio = services.overlap_ratio(candidate, existing)
        self.assertGreater(ratio, 0.3)
        self.assertLess(ratio, 0.7)
        self.assertFalse(services._is_duplicate(candidate, [existing]))

    def test_fast_two_percent_signal_still_marks_duplicate(self):
        existing = self._route_dict(self._straight(lat=0.0))
        candidate = self._route_dict(self._straight(lat=1.0), distance=277.0, duration=14_500)
        # Geometry is distinct, but totals are within 2% -> duplicate.
        self.assertTrue(services._is_duplicate(candidate, [existing]))


class TimeProfileConstructionTests(SimpleTestCase):
    """Per-step breakpoints from OSRM steps / Valhalla maneuvers."""

    def test_osrm_steps_build_cumulative_profile(self):
        raw = {
            "distance": 100 * services.METERS_PER_MILE,
            "duration": 5400,
            "geometry": {"coordinates": [[0.0, 0.0], [1.0, 0.0]]},
            "legs": [
                {
                    "steps": [
                        {"distance": 50 * services.METERS_PER_MILE, "duration": 3600},
                        {"distance": 50 * services.METERS_PER_MILE, "duration": 1800},
                    ]
                }
            ],
        }
        route = services._normalise_route(raw)
        self.assertEqual(route["time_profile"][0], [0.0, 0.0])
        self.assertAlmostEqual(route["time_profile"][1][0], 50.0, places=3)
        self.assertEqual(route["time_profile"][1][1], 3600.0)
        self.assertAlmostEqual(route["time_profile"][-1][0], 100.0, places=3)
        self.assertEqual(route["time_profile"][-1][1], 5400.0)

    def test_osrm_without_steps_omits_profile(self):
        raw = {
            "distance": 100 * services.METERS_PER_MILE,
            "duration": 5400,
            "geometry": {"coordinates": [[0.0, 0.0], [1.0, 0.0]]},
            "legs": [{"steps": []}],
        }
        self.assertNotIn("time_profile", services._normalise_route(raw))

    def test_valhalla_maneuvers_build_profile_with_zero_first_length(self):
        legs = [
            {
                "maneuvers": [
                    {"length": 0.0, "time": 0},
                    {"length": 40.0, "time": 2400},
                    {"length": 60.0, "time": 3000},
                ]
            }
        ]
        profile = services._valhalla_time_profile(legs, 100.0, 5400)
        self.assertEqual(profile[0], [0.0, 0.0])
        self.assertEqual(profile[-1], [100.0, 5400.0])
        self.assertIn([40.0, 2400.0], profile)
        distances = [d for d, _ in profile]
        self.assertEqual(distances, sorted(distances))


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
        self.assertEqual(len(recommended[0]["reason_codes"]), 1)
        self.assertIn(
            recommended[0]["reason_codes"][0],
            {
                "NO_TRAVEL_VETO",
                "FEWEST_SEVERE_MILES",
                "FEWEST_HIGH_MILES",
                "LOWEST_AVERAGE_RISK",
                "SHORTEST_TRAVEL_TIME",
                "ONLY_ROUTE",
            },
        )

        for route in data["routes"]:
            checkpoints = route["checkpoints"]
            self.assertGreater(len(checkpoints), 5)
            self.assertEqual(checkpoints[0]["distance_miles"], 0.0)
            etas = [cp["eta_iso"] for cp in checkpoints]
            self.assertEqual(etas, sorted(etas))
            offsets = [cp["eta_offset_seconds"] for cp in checkpoints]
            self.assertEqual(offsets, sorted(offsets))  # monotonic
            self.assertEqual(offsets[0], 0)
            for cp in checkpoints:
                self.assertEqual(len(cp["hourly_risk_scores"]), 49)
                self.assertIn(cp["risk_level"], risk.LEVEL_NAMES.values())
            summary = route["summary"]
            self.assertEqual(summary["checkpoint_count"], len(checkpoints))
            self.assertIn("severe_miles", summary)
            self.assertIn("high_miles", summary)
            self.assertIn("no_travel_miles", summary)
            self.assertIn("coverage_pct", summary)
            self.assertEqual(summary["coverage_pct"], 100.0)

    @patch("routing.services.fetch_weather", side_effect=_fake_forecasts)
    @patch("routing.services.get_routes")
    @patch("routing.services.geocode")
    def test_time_profile_flows_into_checkpoint_etas(
        self, mock_geocode, mock_routes, mock_weather
    ):
        """Per-segment ETAs: a slow first half delays early checkpoints."""
        mock_geocode.side_effect = self._geocode_side_effect
        route = _fake_route(100.0, 5400)
        route["time_profile"] = [[0, 0], [50, 3600], [100, 5400]]
        mock_routes.return_value = [route]
        response = self.client.post("/api/plan-route/", self.payload, format="json")
        self.assertEqual(response.status_code, 200)

        data = response.json()
        self.assertEqual(data["meta"]["notes"], ["1 distinct route(s) found for this trip."])
        checkpoints = data["routes"][0]["checkpoints"]
        by_distance = {cp["distance_miles"]: cp for cp in checkpoints}
        self.assertEqual(by_distance[25.0]["eta_offset_seconds"], 1800)
        self.assertEqual(by_distance[75.0]["eta_offset_seconds"], 4500)
        offsets = [cp["eta_offset_seconds"] for cp in checkpoints]
        self.assertEqual(offsets, sorted(offsets))
        self.assertEqual(data["routes"][0]["reason_codes"], ["ONLY_ROUTE"])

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
        # Distinct corridors (second route bows ~1 degree north) so the
        # geometry-overlap filter keeps both fallback routes.
        fake = [
            {"distance_miles": 960.0, "duration_seconds": 60000, "geometry": [[32.78, -96.80], [37.0, -92.0], [41.88, -87.62]]},
            {"distance_miles": 990.0, "duration_seconds": 62000, "geometry": [[32.78, -96.80], [38.5, -92.0], [41.88, -87.62]]},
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
