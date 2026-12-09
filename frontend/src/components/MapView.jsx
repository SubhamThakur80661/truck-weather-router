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

import { HEAT_GRADIENT, RISK_LEVELS, checkpointAt, formatEta, heatIntensity, riskColor, riskName, shiftedEtaIso, truckPositionAt } from "../risk";

const ROUTE_COLORS = { selected: "#1565c0", recommended: "#1565c0", other: "#8a94a6" };

const STREET_TILES = {
  url: "https://tile.openstreetmap.org/{z}/{x}/{y}.png",
  options: {
    maxZoom: 18,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
  },
};
// Esri World Imagery (free, no key) + reference labels so roads/places stay
// readable over the photography, Google-hybrid style.
const SATELLITE_TILES = {
  url: "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
  options: {
    maxZoom: 18,
    attribution:
      "Imagery &copy; Esri, Maxar, Earthstar Geographics, and the GIS User Community",
  },
};
const SATELLITE_LABELS = {
  url: "https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}",
  options: { maxZoom: 18, attribution: "Labels &copy; Esri" },
};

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

function checkpointScore(cp, sliderHour, departureOffset, departureIso) {
  return checkpointAt(cp, sliderHour, departureOffset, departureIso).score;
}

function popupValue(value, digits) {
  return value === null || value === undefined ? "—" : value.toFixed(digits);
}

function popupHtml(cp, sliderHour, departureOffset, departureIso) {
  const at = checkpointAt(cp, sliderHour, departureOffset, departureIso);
  const etaAt = checkpointAt(cp, null, departureOffset, departureIso);
  const weatherHeading =
    sliderHour === null ? "" : `<div>Weather at +${sliderHour}h forecast:</div>`;
  const etaRiskLine =
    sliderHour === null
      ? `<div>Risk at ETA: <strong>${riskName(etaAt.score)}</strong></div>`
      : `<div>Risk at +${sliderHour}h: <strong>${riskName(at.score)}</strong> · at ETA: <strong>${riskName(etaAt.score)}</strong></div>`;
  return `
    <div class="checkpoint-popup">
      <div><strong>Mile ${cp.distance_miles.toFixed(1)}</strong> · ETA ${formatEta(shiftedEtaIso(cp, departureOffset))}</div>
      ${weatherHeading}
      <div>Wind: ${popupValue(at.wind_mph, 1)} mph</div>
      <div>Rain: ${popupValue(at.rain_in_hr, 2)} in/hr</div>
      <div>Snow: ${popupValue(at.snow_in_hr, 2)} in/hr</div>
      ${etaRiskLine}
    </div>`;
}

export default function MapView({ routes, selectedId, sliderHour, meta, loading, onSelectRoute, onSelectCheckpoint, hoverRouteId, highlightCheckpoint, focusCheckpoint, departureOffset = 0 }) {
  const departureIso = meta?.departure_datetime ?? null;
  const containerRef = useRef(null);
  const mapRef = useRef(null);
  const layersRef = useRef({ routes: null, checkpoints: null, heat: null, endpoints: null });
  const boundsRef = useRef(null);
  // Checkpoint (by distance) whose popup is open, so slider moves can
  // refresh its values in place instead of closing it.
  const openCheckpointRef = useRef(null);
  const markersRef = useRef(new Map());
  const linesRef = useRef(new Map());
  const hitsRef = useRef(new Map());
  const truckMarkerRef = useRef(null);
  const casingsRef = useRef(new Map());
  const basemapRef = useRef({ streets: null, satellite: null, labels: null });
  const [heatReady, setHeatReady] = useState(false);
  const [basemap, setBasemap] = useState("streets");

  // Initialise the map once; add the heat layer when its plugin arrives.
  // SVG renderer (Leaflet default) enables the stroke draw-in animation;
  // the heat layer still renders on its own canvas.
  useEffect(() => {
    if (mapRef.current) return;
    const map = L.map(containerRef.current, {
      minZoom: 4,
      maxBounds: L.latLngBounds([15, -170], [72, -50]),
      maxBoundsViscosity: 0.8,
      zoomControl: false, // replaced by the Google-style nav stack below
    }).setView([39.5, -98.35], 4);
    basemapRef.current.streets = L.tileLayer(STREET_TILES.url, {
      ...STREET_TILES.options,
      zIndex: 1,
    }).addTo(map);
    L.control.scale({ position: "bottomleft", imperial: true, metric: false }).addTo(map);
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

  // Basemap toggle (Map | Satellite). Only tile layers swap — routes,
  // markers, slider state, popups and draw-in state are untouched.
  // Satellite gets a white casing under each route + darker marker
  // outlines so the data stays readable over photography.
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const layers = basemapRef.current;
    if (basemap === "satellite") {
      if (layers.streets && map.hasLayer(layers.streets)) map.removeLayer(layers.streets);
      if (!layers.satellite) {
        layers.satellite = L.tileLayer(SATELLITE_TILES.url, { ...SATELLITE_TILES.options, zIndex: 1 });
        layers.labels = L.tileLayer(SATELLITE_LABELS.url, { ...SATELLITE_LABELS.options, zIndex: 2 });
      }
      layers.satellite.addTo(map);
      layers.labels.addTo(map);
    } else {
      if (layers.satellite && map.hasLayer(layers.satellite)) map.removeLayer(layers.satellite);
      if (layers.labels && map.hasLayer(layers.labels)) map.removeLayer(layers.labels);
      if (layers.streets && !map.hasLayer(layers.streets)) layers.streets.addTo(map);
    }
    const satellite = basemap === "satellite";
    casingsRef.current.forEach((casing) => {
      casing.setStyle({ opacity: satellite ? 0.9 : 0 });
    });
    markersRef.current.forEach((marker) => {
      marker.setStyle({ color: satellite ? "#10243e" : "#ffffff", weight: satellite ? 2 : 1.5 });
    });
  }, [basemap]);

  // Draw route polylines + endpoints; fit the map when new data arrives.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !routes.length) return;
    const { routes: routeLayer, endpoints } = layersRef.current;
    routeLayer.clearLayers();
    endpoints.clearLayers();
    linesRef.current.clear();
    hitsRef.current.clear();
    casingsRef.current.clear();

    const bounds = L.latLngBounds([]);
    routes.forEach((route) => {
      const selected = route.id === selectedId;
      // White casing under the route: invisible on streets, shown on
      // satellite so the line keeps contrast over dark imagery.
      const casing = L.polyline(route.geometry, {
        color: "#ffffff",
        weight: selected ? 10 : 6,
        opacity: basemap === "satellite" ? 0.9 : 0,
        interactive: false,
      });
      casing.addTo(routeLayer);
      casingsRef.current.set(route.id, casing);
      const line = L.polyline(route.geometry, {
        color: selected ? ROUTE_COLORS.selected : ROUTE_COLORS.other,
        weight: selected ? 6 : 3,
        opacity: selected ? 0.95 : 0.55,
      });
      line.routeId = route.id;
      line.on("click", () => onSelectRoute(route.id));
      line.addTo(routeLayer);
      linesRef.current.set(route.id, line);
      // Invisible wider hit-polyline: thin alternative routes stay easy
      // to click. Shares the visible line's click → same selectedId
      // state the cards use, so card click ↔ map click stay in sync.
      const hit = L.polyline(route.geometry, {
        color: "#000000",
        weight: 14,
        opacity: 0,
      });
      hit.isHitLine = true;
      hit.on("click", () => onSelectRoute(route.id));
      hit.addTo(routeLayer);
      hitsRef.current.set(route.id, hit);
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
      if (layer.routeId === undefined) return; // casings handled below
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
    casingsRef.current.forEach((casing, routeId) => {
      casing.setStyle({ weight: routeId === selectedId ? 10 : 6 });
    });
    // Keep invisible hit-lines on top so the full 14px click width works.
    hitsRef.current.forEach((hit) => hit.bringToFront());
    // Fly to the newly selected route so the eye travels with the switch
    // (instant under reduced motion).
    const map = mapRef.current;
    const selectedLine = linesRef.current.get(selectedId);
    if (map && selectedLine) {
      map.flyToBounds(selectedLine.getBounds().pad(0.08), {
        duration: REDUCED_MOTION ? 0 : 0.9,
      });
    }
  }, [routes, selectedId]);

  // Hover preview: emphasise the hovered card's route without switching.
  useEffect(() => {
    linesRef.current.forEach((line, routeId) => {
      const selected = routeId === selectedId;
      if (hoverRouteId === null || hoverRouteId === undefined) {
        line.setStyle({
          color: selected ? ROUTE_COLORS.selected : ROUTE_COLORS.other,
          weight: selected ? 6 : 3,
          opacity: selected ? 0.95 : 0.55,
        });
      } else if (routeId === hoverRouteId) {
        line.setStyle({ color: ROUTE_COLORS.selected, weight: 8, opacity: 1 });
        line.bringToFront();
      } else {
        line.setStyle({ weight: 3, opacity: 0.35 });
      }
    });
  }, [hoverRouteId, selectedId, routes]);

  // Checkpoint row hover → grow its marker so the eye finds it.
  useEffect(() => {
    markersRef.current.forEach((marker, distance) => {
      marker.setRadius(distance === highlightCheckpoint ? 10 : 6);
      if (distance === highlightCheckpoint) marker.bringToFront();
    });
  }, [highlightCheckpoint, routes, selectedId]);

  // Timeline/table click → fly to the checkpoint and open its popup.
  useEffect(() => {
    if (!focusCheckpoint) return;
    const map = mapRef.current;
    const marker = markersRef.current.get(focusCheckpoint.distance);
    if (!map || !marker) return;
    const latlng = marker.getLatLng();
    map.flyTo(latlng, Math.max(map.getZoom(), 8), { duration: REDUCED_MOTION ? 0 : 0.9 });
    marker.openPopup();
  }, [focusCheckpoint]);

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
      const score = checkpointScore(cp, sliderHour, departureOffset, departureIso);
      const marker = L.circleMarker([cp.lat, cp.lng], {
        radius: 6,
        color: basemap === "satellite" ? "#10243e" : "#ffffff",
        weight: basemap === "satellite" ? 2 : 1.5,
        fillColor: riskColor(score),
        fillOpacity: 0.95,
      })
        .bindPopup(popupHtml(cp, sliderHour, departureOffset, departureIso))
        .addTo(checkpointLayer);
      marker.on("click", () => {
        onSelectCheckpoint?.(cp.distance_miles);
      });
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
        heatIntensity(checkpointScore(cp, sliderHour, departureOffset, departureIso)),
      ]);
      heat.setLatLngs(heatPoints);
    }

    route.checkpoints.forEach((cp) => {
      const marker = markersRef.current.get(cp.distance_miles);
      if (!marker) return;
      marker.setStyle({ fillColor: riskColor(checkpointScore(cp, sliderHour, departureOffset, departureIso)) });
      marker.setPopupContent(popupHtml(cp, sliderHour, departureOffset, departureIso));
    });

    if (openCheckpointRef.current !== null) {
      const open = markersRef.current.get(openCheckpointRef.current);
      if (open && !open.isPopupOpen()) open.openPopup();
    }
  }, [routes, selectedId, sliderHour, heatReady, departureOffset, departureIso]);

  // Truck position marker: shown only in slider mode, at the estimated
  // position for departure + offset + sliderHour along the selected
  // route. Non-interactive so it never fights checkpoint popups.
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const route = routes.find((r) => r.id === selectedId) || routes[0];
    const position =
      sliderHour === null || !route
        ? null
        : truckPositionAt(route, sliderHour, departureOffset, departureIso);
    if (!position) {
      if (truckMarkerRef.current) {
        truckMarkerRef.current.remove();
        truckMarkerRef.current = null;
      }
      return;
    }
    const label = position.arrived
      ? "Truck · arrived"
      : `Estimated position at +${sliderHour}h`;
    const icon = L.divIcon({
      className: "truck-marker-icon",
      html: `<span class="truck-marker"><svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true"><path d="M2 5h12v10H2zM14 9h4.5L22 12.5V15h-8z" fill="currentColor"/><circle cx="6" cy="17.5" r="1.8" fill="currentColor"/><circle cx="17.5" cy="17.5" r="1.8" fill="currentColor"/></svg><span>${position.arrived ? "Truck · arrived" : `Truck +${sliderHour}h`}</span></span>`,
      iconSize: [110, 26],
      iconAnchor: [55, 13],
    });
    if (!truckMarkerRef.current) {
      truckMarkerRef.current = L.marker([position.lat, position.lng], {
        icon,
        interactive: false,
        zIndexOffset: 1000,
        keyboard: false,
      }).addTo(map);
    } else {
      truckMarkerRef.current.setLatLng([position.lat, position.lng]);
      truckMarkerRef.current.setIcon(icon);
    }
    truckMarkerRef.current.bindTooltip(label, {
      permanent: true,
      direction: "top",
      offset: [0, -14],
      className: "truck-tooltip",
    });
  }, [routes, selectedId, sliderHour, departureOffset, departureIso]);

  function fitRoute() {
    if (mapRef.current && boundsRef.current) {
      mapRef.current.fitBounds(boundsRef.current);
    }
  }

  return (
    <div className="map-wrap">
      <div ref={containerRef} className="map" />
      {loading && <div className="map-loading-overlay" aria-hidden="true" />}
      <div className="basemap-toggle" role="group" aria-label="Map style">
        <button
          type="button"
          className={basemap === "streets" ? "active" : ""}
          aria-pressed={basemap === "streets"}
          onClick={() => setBasemap("streets")}
        >
          <span className="basemap-swatch swatch-map" aria-hidden="true" />
          Map
        </button>
        <button
          type="button"
          className={basemap === "satellite" ? "active" : ""}
          aria-pressed={basemap === "satellite"}
          onClick={() => setBasemap("satellite")}
        >
          <span className="basemap-swatch swatch-satellite" aria-hidden="true" />
          Satellite
        </button>
      </div>
      <div className="map-nav" role="group" aria-label="Map navigation">
        <button type="button" className="map-nav-btn" aria-label="Zoom in" title="Zoom in"
          onClick={() => mapRef.current?.zoomIn()}>
          <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M11 5h2v6h6v2h-6v6h-2v-6H5v-2h6z" fill="currentColor" /></svg>
        </button>
        <button type="button" className="map-nav-btn" aria-label="Zoom out" title="Zoom out"
          onClick={() => mapRef.current?.zoomOut()}>
          <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M5 11h14v2H5z" fill="currentColor" /></svg>
        </button>
        {routes.length > 0 && (
          <button type="button" className="map-nav-btn fit-button" aria-label="Fit route" title="Fit route" onClick={fitRoute}>
            <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M12 2a1 1 0 0 1 1 1v2.06A7 7 0 0 1 18.94 11H21a1 1 0 0 1 0 2h-2.06A7 7 0 0 1 13 18.94V21a1 1 0 0 1-2 0v-2.06A7 7 0 0 1 5.06 13H3a1 1 0 0 1 0-2h2.06A7 7 0 0 1 11 5.06V3a1 1 0 0 1 1-1zm0 5a5 5 0 1 0 0 10 5 5 0 0 0 0-10zm0 3.5a1.5 1.5 0 1 1 0 3 1.5 1.5 0 0 1 0-3z" fill="currentColor" /></svg>
          </button>
        )}
      </div>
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
