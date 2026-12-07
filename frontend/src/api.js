const API_URL = import.meta.env.VITE_API_URL || "http://localhost:8000";

/**
 * POST /api/plan-route/ — returns { routes, meta }.
 * Throws an Error with a user-readable message on failure.
 */
export async function planRoute({ origin, destination, departure, loadWeightLb, intervalMiles }) {
  let response;
  try {
    response = await fetch(`${API_URL}/api/plan-route/`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        origin,
        destination,
        departure_datetime: departure.toISOString(),
        load_weight_lb: Number(loadWeightLb),
        sample_interval_miles: Number(intervalMiles),
      }),
    });
  } catch {
    throw new Error("Could not reach the routing service. Is the backend running on port 8000?");
  }

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error || `Request failed (${response.status}). Please check your inputs.`);
  }
  return data;
}
