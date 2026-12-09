import { useEffect, useId, useRef, useState } from "react";

/**
 * Place autocomplete backed by OpenStreetMap Nominatim. Debounced,
 * cached in memory, abortable; any failure hides the dropdown silently
 * and free text stays submittable. Bias viewbox covers the continental
 * US without `bounded`, so non-US places remain findable.
 */
const cache = new Map();
const DEBOUNCE_MS = 350;
const MIN_CHARS = 3;

function shortLabel(item) {
  const address = item.address ?? {};
  const city = address.city || address.town || address.village || address.hamlet || address.municipality;
  const state = address.state || address.region || address.county;
  if (city && state) return `${city}, ${state}`;
  if (city) return city;
  const parts = String(item.display_name ?? "").split(",").map((p) => p.trim()).filter(Boolean);
  return parts.slice(0, 2).join(", ") || String(item.display_name ?? "");
}

export default function PlaceInput({ value, onChange, placeholder, required, ariaLabel }) {
  const [suggestions, setSuggestions] = useState([]);
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const abortRef = useRef(null);
  const timerRef = useRef(null);
  const inputRef = useRef(null);
  const listId = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const optionId = (index) => `${listId}-option-${index}`;

  useEffect(() => () => {
    abortRef.current?.abort();
    if (timerRef.current) clearTimeout(timerRef.current);
  }, []);

  function close() {
    setOpen(false);
    setActiveIndex(-1);
  }

  function select(item) {
    onChange(shortLabel(item));
    close();
    inputRef.current?.focus();
  }

  function handleChange(event) {
    const next = event.target.value;
    onChange(next);
    const query = next.trim();
    if (timerRef.current) clearTimeout(timerRef.current);
    if (query.length < MIN_CHARS) {
      abortRef.current?.abort();
      setSuggestions([]);
      close();
      return;
    }
    timerRef.current = setTimeout(async () => {
      const cacheKey = query.toLowerCase();
      if (cache.has(cacheKey)) {
        const cached = cache.get(cacheKey);
        setSuggestions(cached);
        setOpen(cached.length > 0);
        setActiveIndex(-1);
        return;
      }
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      try {
        const url =
          "https://nominatim.openstreetmap.org/search?format=json&limit=5&addressdetails=1" +
          `&viewbox=-125,24,-66,50&q=${encodeURIComponent(query)}`;
        const response = await fetch(url, { signal: controller.signal });
        if (!response.ok) throw new Error("autocomplete failed");
        const data = await response.json();
        const items = Array.isArray(data) ? data : [];
        cache.set(cacheKey, items);
        // Ignore stale responses: the input may have moved on.
        if (inputRef.current && inputRef.current.value.trim().toLowerCase() !== cacheKey) return;
        setSuggestions(items);
        setOpen(items.length > 0);
        setActiveIndex(-1);
      } catch (err) {
        if (err?.name === "AbortError") return;
        // Silent failure: free text still works.
        setSuggestions([]);
        close();
      }
    }, DEBOUNCE_MS);
  }

  function handleKeyDown(event) {
    if (!open || !suggestions.length) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveIndex((i) => (i + 1) % suggestions.length);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex((i) => (i <= 0 ? suggestions.length - 1 : i - 1));
    } else if (event.key === "Enter" && activeIndex >= 0) {
      event.preventDefault();
      select(suggestions[activeIndex]);
    } else if (event.key === "Escape") {
      event.preventDefault();
      close();
    }
  }

  return (
    <span className="place-input">
      <input
        ref={inputRef}
        value={value}
        onChange={handleChange}
        onKeyDown={handleKeyDown}
        onFocus={() => {
          if (suggestions.length) setOpen(true);
        }}
        onBlur={() => {
          // Delay so a mouse click on an option lands first.
          setTimeout(close, 150);
        }}
        placeholder={placeholder}
        required={required}
        aria-label={ariaLabel}
        role="combobox"
        aria-expanded={open}
        aria-controls={listId}
        aria-activedescendant={open && activeIndex >= 0 ? optionId(activeIndex) : undefined}
        aria-autocomplete="list"
        autoComplete="off"
      />
      {open && suggestions.length > 0 && (
        <ul className="place-suggestions" role="listbox" id={listId}>
          {suggestions.map((item, index) => (
            <li
              key={item.place_id ?? index}
              id={optionId(index)}
              role="option"
              aria-selected={index === activeIndex}
              className={index === activeIndex ? "active" : ""}
              onMouseDown={(event) => {
                event.preventDefault();
                select(item);
              }}
              onMouseEnter={() => setActiveIndex(index)}
            >
              <span className="place-suggestion-label">{shortLabel(item)}</span>
              <span className="place-suggestion-detail">{item.display_name}</span>
            </li>
          ))}
        </ul>
      )}
    </span>
  );
}
