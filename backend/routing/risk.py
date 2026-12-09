"""Weather risk classification for truck routing.

Implements the assessment's risk rules exactly:

Wind (mph):        Low <25 | Moderate 25-34 | High 35-44 | Severe 45-54 | No Travel >=55
Rain (in/hr):      Low <0.10 | Moderate 0.10-0.25 | High 0.25-0.50 | Severe 0.50-1.00 | No Travel >1.00
Snow (in/hr):      Low <0.5 | Moderate 0.5-1.0 | High 1.0-2.0 | Severe 2.0-3.0 | No Travel >3.0

Load adjustments (applied to the wind component):
  * wind >= 55 mph                      -> No Travel (any load)
  * 45-54 mph and load > 30,000 lb      -> No Travel
  * 35-44 mph and load > 40,000 lb      -> Severe

A checkpoint's risk is the worst (maximum) of its wind/rain/snow levels
after load adjustments. Levels map to scores Low=1 .. No Travel=5.

Missing forecast data is never treated as safe weather: if any component
is unavailable the checkpoint scores UNKNOWN (0). Unknown segments are
excluded from the displayed average risk and reported separately as
``unknown_miles``; for ranking only they count as High risk, so a route
with missing data can never win by looking artificially calm.
"""

UNKNOWN = 0
LOW = 1
MODERATE = 2
HIGH = 3
SEVERE = 4
NO_TRAVEL = 5

LEVEL_NAMES = {
    UNKNOWN: "Unknown",
    LOW: "Low",
    MODERATE: "Moderate",
    HIGH: "High",
    SEVERE: "Severe",
    NO_TRAVEL: "No Travel",
}


def wind_risk(wind_mph, load_weight_lb):
    """Risk score from wind speed, including load-based escalation."""
    if wind_mph >= 55:
        return NO_TRAVEL
    if wind_mph >= 45:
        # 45-54 mph: heavy loads (>30,000 lb) must not travel.
        return NO_TRAVEL if load_weight_lb > 30_000 else SEVERE
    if wind_mph >= 35:
        # 35-44 mph: very heavy loads (>40,000 lb) escalate High -> Severe.
        return SEVERE if load_weight_lb > 40_000 else HIGH
    if wind_mph >= 25:
        return MODERATE
    return LOW


def rain_risk(rain_in_hr):
    """Risk score from rainfall rate (inches per hour)."""
    if rain_in_hr > 1.00:
        return NO_TRAVEL
    if rain_in_hr >= 0.50:
        return SEVERE
    if rain_in_hr >= 0.25:
        return HIGH
    if rain_in_hr >= 0.10:
        return MODERATE
    return LOW


def snow_risk(snow_in_hr):
    """Risk score from snowfall rate (inches per hour)."""
    if snow_in_hr > 3.0:
        return NO_TRAVEL
    if snow_in_hr >= 2.0:
        return SEVERE
    if snow_in_hr >= 1.0:
        return HIGH
    if snow_in_hr >= 0.5:
        return MODERATE
    return LOW


def checkpoint_risk(wind_mph, rain_in_hr, snow_in_hr, load_weight_lb):
    """Worst of the three weather components after load adjustments.

    Any missing component (None) makes the checkpoint UNKNOWN — missing
    forecast data must never silently classify as Low.
    """
    if wind_mph is None or rain_in_hr is None or snow_in_hr is None:
        return UNKNOWN
    return max(
        wind_risk(wind_mph, load_weight_lb),
        rain_risk(rain_in_hr),
        snow_risk(snow_in_hr),
    )


def summarise_route(checkpoints, distance_miles, duration_seconds):
    """Aggregate a route's checkpoints into a summary.

    Segment model: segment i runs from checkpoint i to checkpoint i+1 and
    inherits checkpoint i's risk (the weather the truck meets entering that
    stretch). ``severe_miles`` counts miles whose segment risk is Severe or
    No Travel; ``high_miles`` counts miles at exactly High. ``avg_risk`` is
    the distance-weighted mean segment score over segments with forecast
    data; Unknown segments are excluded from it and reported as
    ``unknown_miles``. ``elevated_pct`` is the share of route miles scored
    Moderate or worse. ``ranking_avg_risk`` counts Unknown miles as High
    so missing data can never make a route look safer in the ranking.
    """
    miles_by_level = {LEVEL_NAMES[level]: 0.0 for level in LEVEL_NAMES}
    severe_miles = 0.0
    high_miles = 0.0
    unknown_miles = 0.0
    elevated_miles = 0.0
    weighted_risk_sum = 0.0
    known_miles = 0.0

    for current, nxt in zip(checkpoints, checkpoints[1:]):
        segment_miles = max(nxt["distance_miles"] - current["distance_miles"], 0.0)
        score = current["risk_score"]
        miles_by_level[LEVEL_NAMES[score]] += segment_miles
        if score == UNKNOWN:
            unknown_miles += segment_miles
            continue
        known_miles += segment_miles
        weighted_risk_sum += score * segment_miles
        if score >= MODERATE:
            elevated_miles += segment_miles
        if score >= SEVERE:
            severe_miles += segment_miles
        elif score == HIGH:
            high_miles += segment_miles

    total_segment_miles = sum(miles_by_level.values())
    avg_risk = weighted_risk_sum / known_miles if known_miles else 0.0
    ranking_avg_risk = (
        (weighted_risk_sum + HIGH * unknown_miles) / total_segment_miles
        if total_segment_miles
        else float(HIGH)
    )
    elevated_pct = (
        elevated_miles / total_segment_miles * 100 if total_segment_miles else 0.0
    )
    known_scores = [cp["risk_score"] for cp in checkpoints if cp["risk_score"] != UNKNOWN]
    max_score = max(known_scores, default=UNKNOWN)
    counts_by_level = {LEVEL_NAMES[level]: 0 for level in LEVEL_NAMES}
    for cp in checkpoints:
        counts_by_level[LEVEL_NAMES[cp["risk_score"]]] += 1

    return {
        "distance_miles": round(distance_miles, 1),
        "duration_seconds": int(round(duration_seconds)),
        "severe_miles": round(severe_miles, 1),
        "high_miles": round(high_miles, 1),
        "unknown_miles": round(unknown_miles, 1),
        "elevated_pct": round(elevated_pct, 1),
        "avg_risk": round(avg_risk, 2),
        "ranking_avg_risk": round(ranking_avg_risk, 2),
        "max_risk_level": LEVEL_NAMES[max_score],
        "max_risk_score": max_score,
        "checkpoint_count": len(checkpoints),
        "counts_by_level": counts_by_level,
        "miles_by_level": {name: round(miles, 1) for name, miles in miles_by_level.items()},
    }


def recommendation_key(route):
    """Sort key implementing the required preference order.

    1) fewest Severe miles, 2) fewest High miles, 3) lowest average risk,
    4) shortest travel time.
    """
    summary = route["summary"]
    return (
        summary["severe_miles"],
        summary["high_miles"],
        # Unknown miles count as High here so missing forecasts can never
        # make a route look safer than one with real data.
        summary.get("ranking_avg_risk", summary["avg_risk"]),
        summary["duration_seconds"],
    )


def rank_routes(routes):
    """Sort routes best-first and annotate the winner with a reason."""
    ordered = sorted(routes, key=recommendation_key)
    if not ordered:
        return ordered

    winner = ordered[0]
    winner["recommended"] = True
    for route in ordered[1:]:
        route["recommended"] = False

    if len(ordered) == 1:
        winner["recommendation_reason"] = "Only route available for this trip."
        return ordered

    runner_up = ordered[1]
    w, r = winner["summary"], runner_up["summary"]
    if w["severe_miles"] < r["severe_miles"]:
        reason = (
            f"Fewest severe-risk miles ({w['severe_miles']:.1f} mi vs "
            f"{r['severe_miles']:.1f} mi on the next-best route)."
        )
    elif w["high_miles"] < r["high_miles"]:
        reason = (
            f"Equal severe-risk miles; fewest high-risk miles "
            f"({w['high_miles']:.1f} mi vs {r['high_miles']:.1f} mi)."
        )
    elif w["avg_risk"] < r["avg_risk"]:
        reason = (
            f"Equal severe/high-risk miles; lowest average risk "
            f"({w['avg_risk']:.2f} vs {r['avg_risk']:.2f})."
        )
    else:
        # Round once to whole minutes, matching the frontend's
        # formatDuration, so card and explanation always agree.
        total_minutes = (w["duration_seconds"] + 30) // 60
        reason = (
            "Equal weather risk profile; shortest travel time "
            f"({total_minutes // 60}h {total_minutes % 60:02d}m)."
        )
    winner["recommendation_reason"] = reason
    return ordered
