"""Request validation for POST /api/plan-route/."""

from rest_framework import serializers


class PlanRouteSerializer(serializers.Serializer):
    origin = serializers.CharField(max_length=200)
    destination = serializers.CharField(max_length=200)
    departure_datetime = serializers.CharField(max_length=64)
    load_weight_lb = serializers.FloatField(min_value=1, max_value=200_000)
    sample_interval_miles = serializers.ChoiceField(choices=[10, 25, 50])

    def validate_departure_datetime(self, value):
        from datetime import datetime

        try:
            datetime.fromisoformat(value.replace("Z", "+00:00"))
        except ValueError:
            raise serializers.ValidationError(
                "Must be an ISO 8601 datetime, e.g. 2026-12-07T08:00:00Z."
            )
        return value
