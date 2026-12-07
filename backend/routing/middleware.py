"""Minimal CORS middleware so the frontend can call the API.

Deliberately tiny (no extra dependency). Origins are allowlisted:
the deployed Vercel frontend plus local Vite dev servers by default,
overridable via the CORS_ALLOWED_ORIGINS env var (comma-separated).
No credentials are allowed; the API is anonymous by design.
"""
import os

_DEFAULT_ORIGINS = (
    "https://truck-weather-router-nu.vercel.app,"
    "http://localhost:5173,http://127.0.0.1:5173"
)


def _allowed_origins():
    raw = os.environ.get("CORS_ALLOWED_ORIGINS", _DEFAULT_ORIGINS)
    return {o.strip() for o in raw.split(",") if o.strip()}


class CorsMiddleware:
    def __init__(self, get_response):
        self.get_response = get_response

    def __call__(self, request):
        if request.method == "OPTIONS":
            from django.http import HttpResponse

            response = HttpResponse()
        else:
            response = self.get_response(request)
        origin = request.headers.get("Origin", "")
        if origin and origin in _allowed_origins():
            response["Access-Control-Allow-Origin"] = origin
            response["Vary"] = "Origin"
            response["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS"
            response["Access-Control-Allow-Headers"] = "Content-Type"
        return response
