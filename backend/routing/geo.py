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


def _normalise_time_profile(time_profile):
    """Validate a [[distance_miles, cumulative_seconds], ...] profile.

    Returns a cleaned [(distance, seconds), ...] list, or None when the
    profile is missing or degenerate (fewer than two distinct distances,
    non-monotonic distance/time, or a zero-length span) — callers then
    fall back to constant-speed ETAs.
    """
    if not time_profile:
        return None
    try:
        points = [(float(d), float(s)) for d, s in time_profile]
    except (TypeError, ValueError):
        return None
    cleaned = []
    for dist, secs in points:
        if dist < 0 or secs < 0:
            return None
        if cleaned:
            prev_dist, prev_secs = cleaned[-1]
            if dist < prev_dist or secs < prev_secs:
                return None
            if dist == prev_dist:
                # Vertical step (e.g. a zero-length routing step): keep
                # the later (larger) cumulative time at this distance.
                cleaned[-1] = (dist, secs)
                continue
        cleaned.append((dist, secs))
    if len(cleaned) < 2 or cleaned[-1][0] <= 0 or cleaned[-1][1] <= 0:
        return None
    if cleaned[0][0] > 0:
        cleaned.insert(0, (0.0, 0.0))
    return cleaned


def _profile_seconds_at(profile, distance_miles):
    """Piecewise-linear cumulative seconds at ``distance_miles`` (clamped)."""
    if distance_miles <= profile[0][0]:
        return profile[0][1] if distance_miles > 0 else 0.0
    if distance_miles >= profile[-1][0]:
        return profile[-1][1]
    lo, hi = 0, len(profile) - 1
    while lo < hi:
        mid = (lo + hi) // 2
        if profile[mid][0] < distance_miles:
            lo = mid + 1
        else:
            hi = mid
    idx = lo
    d0, s0 = profile[idx - 1]
    d1, s1 = profile[idx]
    fraction = 0.0 if d1 == d0 else (distance_miles - d0) / (d1 - d0)
    return s0 + (s1 - s0) * fraction


def build_checkpoints(
    geometry, total_miles, duration_seconds, departure, interval_miles, time_profile=None
):
    """Sample checkpoints every ``interval_miles`` along the route.

    Includes the origin (0 mi) and destination (total distance). When a
    valid ``time_profile`` ([[distance_miles, cumulative_seconds], ...]
    breakpoints from the routing engine's per-step times) is supplied,
    each ETA interpolates piecewise-linearly between breakpoints, so slow
    and fast stretches shift checkpoint times realistically. Without one
    (or with a degenerate profile) ETAs assume constant average speed:
    ETA = departure + (distance / total) * duration. ETAs are monotonic
    non-decreasing by construction. Each checkpoint also carries
    ``eta_offset_seconds`` (int seconds from departure to its ETA).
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

    profile = _normalise_time_profile(time_profile)
    checkpoints = []
    last_offset = 0
    for target in targets:
        lat, lng = interpolate_at_distance(geometry, distances, target / scale)
        if profile is not None:
            offset = _profile_seconds_at(profile, target)
        else:
            fraction = (target / total_miles) if total_miles > 0 else 0.0
            offset = fraction * duration_seconds
        # Enforce monotonic non-decreasing ETAs even if a profile's
        # rounding would otherwise step backwards.
        offset_seconds = max(int(round(offset)), last_offset)
        last_offset = offset_seconds
        eta = departure + timedelta(seconds=offset_seconds)
        checkpoints.append(
            {
                "lat": round(lat, 6),
                "lng": round(lng, 6),
                "distance_miles": round(target, 2),
                "eta": eta,
                "eta_offset_seconds": offset_seconds,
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
