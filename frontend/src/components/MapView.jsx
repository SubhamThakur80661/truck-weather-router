import { useEffect, useRef, useState } from "react";
import L from "leaflet";
import "leaflet/dist/leaflet.css";

// leaflet.heat is a UMD plugin that expects a global `L`. A static import can
// throw in production bundles (where Rollup does not set window.L) and blank
// the whole app, so load it lazily after exposing L, and degrade gracefully
// to markers-only if it ever fails.
let heatPluginPromise = null;
function loadHeatPlugin() {
  if (!heatPluginPromise) {
    window.L = L;
    heatPluginPromise = import("leaflet.heat").catch(() => null);
  }
  return heatPluginPromise;
}

import { HEAT_GRADIENT, RISK_LEVELS, checkpointAt, formatEta, heatIntensity, riskColor, riskName } from "../risk";

const ROUTE_COLORS = { selected: "#1565c0", recommended: "#1565c0", other: "#8a94a6" };

const REDUCED_MOTION =
  typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * Signature motion 1 — route draw-in: the polyline draws itself along the
 * road (stroke-dashoffset). SVG renderer makes this a compositor-friendly
 * stroke animation; reduced-motion shows the finished line instantly.
 */
function drawIn(line, durationMs) {
  if (REDUCED_MOTION) return;
  const el = line.getElement?.();
  if (!el || typeof el.getTotalLength !== "function") return;
  const length = el.getTotalLength();
  if (!length) return;
  el.style.strokeDasharray = `${length}`;
  el.style.strokeDashoffset = `${length}`;
  // Force reflow so the transition starts from the hidden state.
  void el.getBoundingClientRect();
  el.style.transition = `stroke-dashoffset ${durationMs}ms cubic-bezier(0.22, 1, 0.36, 1)`;
  el.style.strokeDashoffset = "0";
  const clear = () => {
    el.style.strokeDasharray = "";
    el.style.strokeDashoffset = "";
    el.style.transition = "";
    el.removeEventListener("transitionend", clear);
  };
  el.addEventListener("transitionend", clear);
  setTimeout(clear, durationMs + 120);
}

function checkpointScore(cp, sliderHour) {
  return checkpointAt(cp, sliderHour).score;
}

function popupHtml(cp, sliderHour) {
  const at = checkpointAt(cp, sliderHour);
  const weatherHeading =
    sliderHour === null ? "" : `<div>Weather at +${sliderHour}h forecast:</div>`;
  const etaRiskLine =
    sliderHour === null
      ? `<div>Risk at ETA: <strong>${cp.risk_level}</strong></div>`
      : `<div>Risk at +${sliderHour}h: <strong>${riskName(at.score)}</strong> · at ETA: <strong>${cp.risk_level}</strong></div>`;
  return `
    <div class="checkpoint-popup">
      <div><strong>Mile ${cp.distance_miles.toFixed(1)}</strong> · ETA ${formatEta(cp.eta_iso)}</div>
      ${weatherHeading}
      <div>Wind: ${at.wind_mph.toFixed(1)} mph</div>
      <div>Rain: ${at.rain_in_hr.toFixed(2)} in/hr</div>
      <div>Snow: ${at.snow_in_hr.toFixed(2)} in/hr</div>
      ${etaRiskLine}
    </div>`;
}

export default function MapView({ routes, selectedId, sliderHour, meta, loading, onSelectRoute }) {
  const containerRef = useRef(null);
  const mapRef = useRef(null);
  const layersRef = useRef({ routes: null, checkpoints: null, heat: null, endpoints: null });
  const boundsRef = useRef(null);
  // Checkpoint (by distance) whose popup is open, so slider moves can
  // refresh its values in place instead of closing it.
  const openCheckpointRef = useRef(null);
  const markersRef = useRef(new Map());
  const linesRef = useRef(new Map());
  const [heatReady, setHeatReady] = useState(false);

  // Initialise the map once; add the heat layer when its plugin arrives.
  // SVG renderer (Leaflet default) enables the stroke draw-in animation;
  // the heat layer still renders on its own canvas.
  useEffect(() => {
    if (mapRef.current) return;
    const map = L.map(containerRef.current, {
      minZoom: 4,
      maxBounds: L.latLngBounds([15, -170], [72, -50]),
      maxBoundsViscosity: 0.8,
    }).setView([39.5, -98.35], 4);
    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 18,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    }).addTo(map);
    layersRef.current.routes = L.layerGroup().addTo(map);
    layersRef.current.checkpoints = L.layerGroup().addTo(map);
    layersRef.current.endpoints = L.layerGroup().addTo(map);
    mapRef.current = map;

    let cancelled = false;
    loadHeatPlugin().then(() => {
      if (cancelled || !mapRef.current || typeof L.heatLayer !== "function") return;
      layersRef.current.heat = L.heatLayer([], {
        radius: 38,
        blur: 24,
        maxZoom: 9,
        max: 1.0,
        gradient: HEAT_GRADIENT,
      }).addTo(map);
      setHeatReady(true);
    });

    return () => {
      cancelled = true;
      map.remove();
      mapRef.current = null;
    };
  }, []);

  // Draw route polylines + endpoints; fit the map when new data arrives.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !routes.length) return;
    const { routes: routeLayer, endpoints } = layersRef.current;
    routeLayer.clearLayers();
    endpoints.clearLayers();
    linesRef.current.clear();

    const bounds = L.latLngBounds([]);
    routes.forEach((route) => {
      const selected = route.id === selectedId;
      const line = L.polyline(route.geometry, {
        color: selected ? ROUTE_COLORS.selected : ROUTE_COLORS.other,
        weight: selected ? 6 : 3,
        opacity: selected ? 0.95 : 0.55,
      });
      line.routeId = route.id;
      line.on("click", () => onSelectRoute(route.id));
      line.addTo(routeLayer);
      linesRef.current.set(route.id, line);
      bounds.extend(line.getBounds());
    });

    if (meta) {
      const esc = (s) =>
        String(s ?? "").replace(/[&<>"']/g, (c) => ({
          "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
        }[c]));
      const addEndpoint = (place, label) => {
        L.circleMarker([place.lat, place.lng], {
          radius: 7,
          color: "#111",
          weight: 2,
          fillColor: "#fff",
          fillOpacity: 1,
        })
          .bindPopup(`<strong>${esc(label)}</strong><br/>${esc(place.name)}`)
          .addTo(endpoints);
      };
      addEndpoint(meta.origin, "Origin");
      addEndpoint(meta.destination, "Destination");
    }

    map.fitBounds(bounds.pad(0.08));
    boundsRef.current = bounds.pad(0.08);

    // Draw the selected road in; alternatives settle quickly behind it.
    const selectedLine = linesRef.current.get(selectedId) ?? linesRef.current.values().next().value;
    routes.forEach((route) => {
      const line = linesRef.current.get(route.id);
      if (line && line !== selectedLine) drawIn(line, 500);
    });
    if (selectedLine) drawIn(selectedLine, 950);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [routes]);

  // Restyle polylines when the selection changes (without refitting);
  // the newly selected road redraws itself so the eye follows the switch.
  useEffect(() => {
    const { routes: routeLayer } = layersRef.current;
    if (!routeLayer) return;
    routeLayer.eachLayer((layer) => {
      const selected = layer.routeId === selectedId;
      layer.setStyle({
        color: selected ? ROUTE_COLORS.selected : ROUTE_COLORS.other,
        weight: selected ? 6 : 3,
        opacity: selected ? 0.95 : 0.55,
      });
      if (selected) {
        layer.bringToFront();
        drawIn(layer, 550);
      }
    });
  }, [routes, selectedId]);

  // Create checkpoint markers for the selected route. Markers persist
  // across slider moves so their colours can morph (next effect).
  useEffect(() => {
    const { checkpoints: checkpointLayer } = layersRef.current;
    if (!checkpointLayer) return;
    checkpointLayer.clearLayers();
    markersRef.current.clear();

    const route = routes.find((r) => r.id === selectedId) || routes[0];
    if (!route) return;

    route.checkpoints.forEach((cp) => {
      const score = checkpointScore(cp, sliderHour);
      const marker = L.circleMarker([cp.lat, cp.lng], {
        radius: 6,
        color: "#ffffff",
        weight: 1.5,
        fillColor: riskColor(score),
        fillOpacity: 0.95,
      })
        .bindPopup(popupHtml(cp, sliderHour))
        .addTo(checkpointLayer);
      marker.on("popupopen", () => {
        openCheckpointRef.current = cp.distance_miles;
      });
      marker.on("popupclose", () => {
        if (openCheckpointRef.current === cp.distance_miles) openCheckpointRef.current = null;
      });
      markersRef.current.set(cp.distance_miles, marker);
    });

    if (openCheckpointRef.current !== null) {
      const reopened = markersRef.current.get(openCheckpointRef.current);
      if (reopened) reopened.openPopup();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [routes, selectedId]);

  // Signature motion 2 — risk morph: slider moves restyle existing
  // markers in place (CSS fill transition), refresh popup contents and
  // heat intensities. No refetch, no layer rebuild, popups stay open.
  useEffect(() => {
    const { heat } = layersRef.current;
    const route = routes.find((r) => r.id === selectedId) || routes[0];
    if (!route) {
      heat?.setLatLngs([]);
      return;
    }

    if (heat) {
      const heatPoints = route.checkpoints.map((cp) => [
        cp.lat,
        cp.lng,
        heatIntensity(checkpointScore(cp, sliderHour)),
      ]);
      heat.setLatLngs(heatPoints);
    }

    route.checkpoints.forEach((cp) => {
      const marker = markersRef.current.get(cp.distance_miles);
      if (!marker) return;
      marker.setStyle({ fillColor: riskColor(checkpointScore(cp, sliderHour)) });
      marker.setPopupContent(popupHtml(cp, sliderHour));
    });

    if (openCheckpointRef.current !== null) {
      const open = markersRef.current.get(openCheckpointRef.current);
      if (open && !open.isPopupOpen()) open.openPopup();
    }
  }, [routes, selectedId, sliderHour, heatReady]);

  function fitRoute() {
    if (mapRef.current && boundsRef.current) {
      mapRef.current.fitBounds(boundsRef.current);
    }
  }

  return (
    <div className="map-wrap">
      <div ref={containerRef} className="map" />
      {loading && <div className="map-loading-overlay" aria-hidden="true" />}
      {routes.length > 0 && (
        <button type="button" className="fit-button" onClick={fitRoute}>
          Fit route
        </button>
      )}
      <div className="map-legend">
        <strong>Weather risk (1–5)</strong>
        {RISK_LEVELS.map((level) => (
          <div key={level.score} className="legend-row">
            <span className="risk-dot" style={{ backgroundColor: level.color }} />
            {level.score} · {level.name}
          </div>
        ))}
        <div className="legend-note">Heatmap + markers follow the forecast slider.</div>
      </div>
    </div>
  );
}
