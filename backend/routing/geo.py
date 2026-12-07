"""Geographic helpers: distances, checkpoint interpolation, ETAs."""

import math
from datetime import timedelta

EARTH_RADIUS_MILES = 3958.7613


def haversine_miles(lat1, lng1, lat2, lng2):
    """Great-circle distance in miles between two lat/lng points."""
    phi1, phi2 = math.radians(lat1), math.radians(lat2)
    d_phi = math.radians(lat2 - lat1)
    d_lambda = math.radians(lng2 - lng1)
    a = math.sin(d_phi / 2) ** 2 + math.cos(phi1) * math.cos(phi2) * math.sin(d_lambda / 2) ** 2
    return 2 * EARTH_RADIUS_MILES * math.asin(math.sqrt(a))


def cumulative_distances(geometry):
    """Cumulative distance (miles) at each vertex of a [[lat, lng], ...] path."""
    distances = [0.0]
    for (lat1, lng1), (lat2, lng2) in zip(geometry, geometry[1:]):
        distances.append(distances[-1] + haversine_miles(lat1, lng1, lat2, lng2))
    return distances


def interpolate_at_distance(geometry, distances, target_miles):
    """Lat/lng at ``target_miles`` along the path (linear within a segment)."""
    if target_miles <= 0:
        return geometry[0]
    if target_miles >= distances[-1]:
        return geometry[-1]

    # Binary search for the segment containing target_miles.
    lo, hi = 0, len(distances) - 1
    while lo < hi:
        mid = (lo + hi) // 2
        if distances[mid] < target_miles:
            lo = mid + 1
        else:
            hi = mid
    idx = lo
    seg_start, seg_end = distances[idx - 1], distances[idx]
    fraction = 0.0 if seg_end == seg_start else (target_miles - seg_start) / (seg_end - seg_start)
    lat1, lng1 = geometry[idx - 1]
    lat2, lng2 = geometry[idx]
    return [lat1 + (lat2 - lat1) * fraction, lng1 + (lng2 - lng1) * fraction]


def build_checkpoints(geometry, total_miles, duration_seconds, departure, interval_miles):
    """Sample checkpoints every ``interval_miles`` along the route.

    Includes the origin (0 mi) and destination (total distance). Each
    checkpoint's ETA assumes constant average speed:
    ETA = departure + (distance / total) * duration.
    """
    if not geometry:
        return []
    distances = cumulative_distances(geometry)
    path_miles = distances[-1]
    # Use the routing engine's distance for ETAs/summary, but interpolate
    # positions against the geometry's own measured length.
    scale = (total_miles / path_miles) if path_miles > 0 else 1.0

    targets = []
    d = 0.0
    while d < total_miles:
        targets.append(d)
        d += interval_miles
    # Avoid a near-duplicate final checkpoint when the route length lands
    # just past an interval multiple (e.g. 925.4 mi at 25 mi spacing).
    if total_miles - targets[-1] < 2.0 and len(targets) > 1:
        targets[-1] = total_miles
    else:
        targets.append(total_miles)

    checkpoints = []
    for target in targets:
        lat, lng = interpolate_at_distance(geometry, distances, target / scale)
        fraction = (target / total_miles) if total_miles > 0 else 0.0
        eta = departure + timedelta(seconds=fraction * duration_seconds)
        checkpoints.append(
            {
                "lat": round(lat, 6),
                "lng": round(lng, 6),
                "distance_miles": round(target, 2),
                "eta": eta,
            }
        )
    return checkpoints


def simplify_geometry(geometry, max_points=2000):
    """Stride-sample a polyline down to at most ``max_points`` vertices."""
    if len(geometry) <= max_points:
        return geometry
    step = math.ceil(len(geometry) / max_points)
    simplified = geometry[::step]
    if simplified[-1] != geometry[-1]:
        simplified.append(geometry[-1])
    return simplified
