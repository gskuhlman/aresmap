/* EIEDN Linn County field map — offline MapLibre basemap + shared features. */
(function () {
  "use strict";

  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));

  const CATEGORY = {
    damage:   { label: "Damage",   color: "#d64545", short: "Damage" },
    hazard:   { label: "Hazard",   color: "#e8932b", short: "Hazard" },
    resource: { label: "Resource", color: "#2f80ed", short: "Resource" },
    shelter:  { label: "Shelter",  color: "#2e9e5b", short: "Shelter" },
    staging:  { label: "Staging",  color: "#8e5bd8", short: "Staging" },
    note:     { label: "Note",     color: "#64748b", short: "Note" },
  };
  const CATEGORIES = Object.keys(CATEGORY);
  const STATUS_LABEL = { open: "Open", in_progress: "In progress", resolved: "Resolved" };
  const SEVERITY_LABEL = {
    "": "", unknown: "Unknown", none: "None", minor: "Minor",
    major: "Major", destroyed: "Destroyed", inaccessible: "Inaccessible",
  };
  const STRUCTURE_LABEL = {
    "": "", single_family: "Single-family home", multi_family: "Multi-family",
    mobile_home: "Mobile home", commercial: "Commercial", industrial: "Industrial",
    public: "Public / critical facility", infrastructure: "Infrastructure", other: "Other",
  };
  const OCCUPANCY_LABEL = { "": "", occupied: "Occupied", vacant: "Vacant", unknown: "Unknown" };
  const SAFETY_LABEL = { "": "", safe: "Safe to enter", restricted: "Restricted use", unsafe: "Unsafe to enter" };

  const state = {
    map: null,
    popup: null,
    features: [],
    byId: new Map(),
    selectedId: null,
    filters: { categories: new Set(CATEGORIES), status: "", severity: "", text: "" },
    mode: null,            // point | line | polygon | move
    draft: [],             // [[lon,lat], ...]
    movingId: null,
    editing: null,         // feature being edited
    formGeometry: null,
    photoFile: null,
    photoRemoved: false,
    existingPhoto: "",
    lastClickPixel: null,
    offlineToastShown: false,
    lastLoaded: null,
    pollTimer: null,
    mapLoaded: false,
    event: null,          // active event object, or null when none is running
    eventInfo: null,       // last /api/event payload (counts, last event)
    eventSeen: false,      // true once the first event state has been observed
    viewEventId: null,     // set while viewing a past event's map (read-only)
    viewEventName: "",
  };

  const els = {};

  document.addEventListener("DOMContentLoaded", init);

  function init() {
    cacheElements();
    buildCategoryChips();
    bindUi();
    initMap();
    registerServiceWorker();
    refreshFeatures({ initial: true });
    state.pollTimer = setInterval(() => {
      if (document.visibilityState === "visible" && !state.editing && !state.mode) {
        refreshFeatures({ silent: true });
      }
    }, 25000);
  }

  function cacheElements() {
    const ids = [
      "map", "sidebar", "sidebar-toggle", "search", "search-clear", "add-pin-btn",
      "draw-line-btn", "draw-area-btn", "menu-btn", "menu-panel", "stats",
      "stat-total", "stat-open", "stat-damage", "category-chips", "filter-status",
      "filter-severity", "reset-filters", "feature-list", "result-count",
      "empty-state", "refresh-btn", "connection-dot", "connection-text",
      "last-updated", "draw-hint", "draw-hint-text", "draw-finish", "draw-cancel",
      "loading", "coord-readout", "fit-btn", "import-btn", "export-btn",
      "import-file", "toggle-county", "toggle-labels", "legend-note", "modal",
      "modal-title", "modal-close", "feature-form", "geometry-note", "f-title",
      "f-category", "f-status", "f-severity", "f-reporter", "f-address",
      "f-description", "damage-fields", "f-structure", "f-occupancy", "f-safety",
      "f-loss", "f-team", "f-photo", "photo-remove", "photo-preview",
      "photo-preview-img", "photo-preview-name", "coords-line", "form-error",
      "delete-btn", "cancel-btn", "save-btn", "toast",
      "event-chip", "event-chip-text", "events-btn", "event-modal",
      "event-modal-title", "event-modal-close", "event-modal-body",
    ];
    ids.forEach((id) => { els[id.replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = document.getElementById(id); });
  }

  /* ---------------- Map ---------------- */

  function initMap() {
    if (!window.maplibregl) {
      showFatal("Map library failed to load. Check that vendor/maplibre-gl.js is being served by this server.");
      return;
    }
    if (typeof maplibregl.supported === "function" && !maplibregl.supported()) {
      showFatal("This browser cannot display the interactive map (WebGL is unavailable). " +
        "Try Chrome, Edge, or Firefox with hardware acceleration enabled. " +
        "The entry list and data API still work, but the map canvas cannot render here.");
      return;
    }

    try {
      if (window.pmtiles && window.pmtiles.Protocol) {
        const protocol = new window.pmtiles.Protocol();
        maplibregl.addProtocol("pmtiles", protocol.tile);
      } else {
        console.warn("PMTiles protocol not available; basemap tiles may not load.");
      }
    } catch (err) {
      console.warn("PMTiles protocol setup failed:", err);
    }

    let map;
    try {
      map = new maplibregl.Map({
        container: els.map,
        style: "style.json",
        center: [-91.62, 42.03],
        zoom: 10.1,
        minZoom: 7,
        maxZoom: 19,
        hash: true,
        attributionControl: true,
        failIfMajorPerformanceCaveat: false,
      });
    } catch (err) {
      const detail = err && err.message ? err.message : String(err);
      let hint = " Try a current version of Chrome, Edge, or Firefox.";
      // Chrome on machines without a GPU (VMs with virtual graphics) refuses to
      // silently fall back to software WebGL; the user must opt in explicitly.
      if (/webglcontextcreationerror|Failed to initialize WebGL/i.test(detail)) {
        hint = " This machine appears to have no working GPU, so WebGL is blocked. " +
          "In Chrome, software WebGL must be allowed explicitly: on this server it is " +
          "enabled by the EnableUnsafeSwiftShader policy; on other machines, launch " +
          "Chrome with --enable-unsafe-swiftshader. Firefox works because it ships " +
          "its own software WebGL renderer.";
      }
      showFatal("The map could not start in this browser. " + detail + hint);
      console.error("Map init failed:", err);
      return;
    }
    state.map = map;

    // Safety net: never leave the user staring at "Loading offline map..." forever.
    setTimeout(() => {
      if (!state.mapLoaded && els.loading && !els.loading.classList.contains("gone")) {
        const webgl = (function () {
          try { const c = document.createElement("canvas"); return !!(c.getContext("webgl") || c.getContext("webgl2")); }
          catch (_) { return false; }
        })();
        showFatal("The map is taking too long to load.\n\n" +
          "WebGL available: " + (webgl ? "yes" : "no") + "\n" +
          "Map library: " + (window.maplibregl ? "loaded" : "missing") + "\n" +
          "PMTiles library: " + (window.pmtiles ? "loaded" : "missing") + "\n\n" +
          "If WebGL is unavailable, try Chrome/Edge/Firefox with hardware acceleration. " +
          "If libraries are missing, check that this page was loaded from the map server (not opened as a local file).");
      }
    }, 15000);

    map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), "top-right");
    map.addControl(new maplibregl.ScaleControl({ maxWidth: 110, unit: "imperial" }), "bottom-left");
    map.addControl(new maplibregl.GeolocateControl({
      positionOptions: { enableHighAccuracy: true },
      trackUserLocation: true,
      showAccuracyCircle: true,
    }), "top-right");

    state.popup = new maplibregl.Popup({ maxWidth: "320px", offset: 14, closeButton: true });
    state.popup.on("close", () => setSelected(null));

    let mapErrorTimer = null;

    map.on("load", () => {
      state.mapLoaded = true;
      if (mapErrorTimer) { clearTimeout(mapErrorTimer); mapErrorTimer = null; }
      addMapLayers();
      refreshFeatures({ silent: true });
      setTimeout(() => {
        if (els.loading) {
          els.loading.classList.add("gone");
          setTimeout(() => els.loading.remove(), 700);
        }
      }, 250);
    });

    map.on("error", (e) => {
      const msg = e && e.error ? String(e.error.message || e.error) : "map error";
      console.warn("MapLibre:", msg);
      // A single missing tile is not fatal, so wait a moment after an error.
      // If the map still has not loaded, the overlay would otherwise hang
      // forever; replace it with something actionable.
      if (!state.mapLoaded) {
        if (!mapErrorTimer) {
          mapErrorTimer = setTimeout(() => {
            mapErrorTimer = null;
            if (!state.mapLoaded) {
              showFatal("The basemap did not finish loading.\n\n" + msg +
                "\n\nCheck that eiedn-map is running and that style.json, tiles/linn.pmtiles, fonts, and sprites are reachable.");
            }
          }, 4000);
        }
      } else if (/style|sprite|glyph|source/i.test(msg) && !state.offlineToastShown) {
        state.offlineToastShown = true;
        toast("Basemap had trouble loading. Check the tile file and asset paths.", true);
      }
    });

    map.on("mousemove", (e) => {
      els.coordReadout.textContent =
        e.lngLat.lat.toFixed(5) + ", " + e.lngLat.lng.toFixed(5) +
        "  ·  z" + map.getZoom().toFixed(1);
    });

    map.on("click", onMapClick);
    map.on("dblclick", onMapDblClick);

    map.on("mouseenter", "features-circle", () => { map.getCanvas().style.cursor = "pointer"; });
    map.on("mouseleave", "features-circle", () => { restoreCursor(); });
    map.on("mouseenter", "features-line", () => { map.getCanvas().style.cursor = "pointer"; });
    map.on("mouseleave", "features-line", () => { restoreCursor(); });
    map.on("mouseenter", "features-fill", () => { map.getCanvas().style.cursor = "pointer"; });
    map.on("mouseleave", "features-fill", () => { restoreCursor(); });
  }

  function addMapLayers() {
    const map = state.map;
    const empty = { type: "FeatureCollection", features: [] };
    const categoryColor = ["match", ["get", "category"]].concat(
      CATEGORIES.flatMap((c) => [c, CATEGORY[c].color]),
      ["#64748b"]
    );

    map.addSource("features", { type: "geojson", data: empty });
    map.addSource("draft", { type: "geojson", data: empty });
    map.addSource("county", { type: "geojson", data: "linn-county.geojson" });

    map.addLayer({
      id: "county-outline", type: "line", source: "county",
      paint: { "line-color": "#334155", "line-width": 1.2, "line-opacity": 0.4, "line-dasharray": [3, 2] },
    });

    map.addLayer({
      id: "features-fill", type: "fill", source: "features",
      filter: ["==", ["geometry-type"], "Polygon"],
      paint: { "fill-color": categoryColor, "fill-opacity": 0.16 },
    });

    map.addLayer({
      id: "features-line", type: "line", source: "features",
      filter: ["in", ["geometry-type"], ["literal", ["LineString", "Polygon"]]],
      layout: { "line-join": "round", "line-cap": "round" },
      paint: {
        "line-color": categoryColor,
        "line-width": ["case", ["==", ["geometry-type"], "Polygon"], 2, 3],
        "line-opacity": 0.92,
      },
    });

    map.addLayer({
      id: "features-circle", type: "circle", source: "features",
      filter: ["==", ["geometry-type"], "Point"],
      paint: {
        "circle-radius": ["interpolate", ["linear"], ["zoom"], 7, 4.5, 12, 6.5, 16, 9],
        "circle-color": categoryColor,
        "circle-stroke-color": "#ffffff",
        "circle-stroke-width": 2,
        "circle-opacity": 0.95,
      },
    });

    map.addLayer({
      id: "selected-fill", type: "fill", source: "features",
      filter: ["all", ["==", ["get", "id"], -1], ["==", ["geometry-type"], "Polygon"]],
      paint: { "fill-color": "#0f172a", "fill-opacity": 0.1 },
    });
    map.addLayer({
      id: "selected-line", type: "line", source: "features",
      filter: ["all", ["==", ["get", "id"], -1], ["in", ["geometry-type"], ["literal", ["LineString", "Polygon"]]]],
      paint: { "line-color": "#0f172a", "line-width": 7, "line-opacity": 0.35 },
    });
    map.addLayer({
      id: "selected-circle", type: "circle", source: "features",
      filter: ["all", ["==", ["get", "id"], -1], ["==", ["geometry-type"], "Point"]],
      paint: {
        "circle-radius": ["interpolate", ["linear"], ["zoom"], 7, 10, 12, 12, 16, 16],
        "circle-color": "rgba(0,0,0,0)",
        "circle-stroke-color": "#0f172a",
        "circle-stroke-width": 2.5,
      },
    });

    map.addLayer({
      id: "draft-fill", type: "fill", source: "draft",
      filter: ["==", ["geometry-type"], "Polygon"],
      paint: { "fill-color": "#1f6feb", "fill-opacity": 0.14 },
    });
    map.addLayer({
      id: "draft-line", type: "line", source: "draft",
      filter: ["in", ["geometry-type"], ["literal", ["LineString", "Polygon"]]],
      layout: { "line-join": "round", "line-cap": "round" },
      paint: { "line-color": "#1f6feb", "line-width": 2.5, "line-dasharray": [2, 1.2] },
    });
    map.addLayer({
      id: "draft-point", type: "circle", source: "draft",
      filter: ["==", ["geometry-type"], "Point"],
      paint: {
        "circle-radius": 4.5, "circle-color": "#1f6feb",
        "circle-stroke-color": "#ffffff", "circle-stroke-width": 2,
      },
    });

    map.addLayer({
      id: "features-label", type: "symbol", source: "features",
      minzoom: 12,
      filter: ["all", ["==", ["geometry-type"], "Point"], ["!=", ["get", "title"], ""]],
      layout: {
        "text-field": ["get", "title"],
        "text-font": ["Noto Sans Medium"],
        "text-size": ["interpolate", ["linear"], ["zoom"], 12, 10.5, 15, 12.5, 18, 14],
        "text-offset": [0, 1.3],
        "text-anchor": "top",
        "text-max-width": 9,
        "text-optional": true,
        "text-allow-overlap": false,
      },
      paint: {
        "text-color": "#1f2937",
        "text-halo-color": "rgba(255,255,255,0.92)",
        "text-halo-width": 2,
      },
    });
  }

  function restoreCursor() {
    const map = state.map;
    if (!map) return;
    if (state.mode === "line" || state.mode === "polygon") map.getCanvas().style.cursor = "crosshair";
    else if (state.mode === "point" || state.mode === "move") map.getCanvas().style.cursor = "crosshair";
    else map.getCanvas().style.cursor = "";
  }

  /* ---------------- Data ---------------- */

  async function api(path, options) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const res = await fetch(path, Object.assign({ signal: controller.signal }, options || {}));
      const text = await res.text();
      let data = null;
      try { data = text ? JSON.parse(text) : null; } catch (_) { /* non-JSON */ }
      if (!res.ok) {
        const err = new Error((data && data.error) || ("Request failed (" + res.status + ")"));
        err.status = res.status;
        err.data = data;
        throw err;
      }
      return data;
    } finally {
      clearTimeout(timer);
    }
  }

  async function refreshFeatures(opts) {
    opts = opts || {};
    try {
      const featuresUrl = state.viewEventId != null
        ? "api/features?event_id=" + state.viewEventId
        : "api/features";
      const [info, fc] = await Promise.all([api("api/event"), api(featuresUrl)]);
      state.features = (fc && fc.features) || [];
      state.byId = new Map(state.features.map((f) => [Number(f.properties.id), f]));
      state.lastLoaded = new Date();
      setConnection(true);
      applyEventInfo(info, opts);
      updateMapData();
      renderAll();
      if (!opts.silent && !opts.initial) toast("Map entries refreshed");
    } catch (err) {
      setConnection(false);
      if (!opts.silent) toast("Could not load entries: " + err.message, true);
      if (opts.initial) {
        els.emptyState.hidden = false;
        els.emptyState.textContent = "Could not reach the map server. Check that app.py is running.";
      }
    }
  }

  function updateMapData() {
    const map = state.map;
    if (!map || !map.getSource("features")) return;
    map.getSource("features").setData({ type: "FeatureCollection", features: state.features });
  }

  function setConnection(ok) {
    els.connectionDot.classList.toggle("ok", ok);
    els.connectionDot.classList.toggle("bad", !ok);
    els.connectionText.textContent = ok ? "Connected" : "Server unreachable";
    els.lastUpdated.textContent = ok && state.lastLoaded ? "Updated " + relTime(state.lastLoaded) : "—";
  }

  /* ---------------- Events ---------------- */

  const TL_LABEL = {
    event_started: "Started",
    event_stopped: "Stopped",
    feature_created: "Added",
    feature_updated: "Updated",
    feature_resolved: "Resolved",
    feature_deleted: "Deleted",
    features_imported: "Imported",
  };

  function applyEventInfo(info, opts) {
    const prev = state.event;
    state.eventInfo = info || {};
    state.event = state.eventInfo.event || null;
    const changed = (!prev && state.event) || (prev && !state.event) ||
      (prev && state.event && prev.id !== state.event.id);
    const first = !state.eventSeen;
    state.eventSeen = true;
    updateEventUi();
    if (changed && !first && !opts.noToast) {
      toast(state.event
        ? "Event started: " + state.event.name
        : "Event stopped" + (prev ? ": " + prev.name : ""));
    }
  }

  function canEditNow() {
    if (!state.event) return false;
    return state.viewEventId == null || state.viewEventId === state.event.id;
  }

  function ensureEditable() {
    if (canEditNow()) return true;
    if (state.viewEventId != null) {
      toast("You are viewing a closed event. Return to the active event to edit.", true);
    } else {
      toast("No active event. Start one from the button in the top bar first.", true);
    }
    return false;
  }

  function updateEventUi() {
    const active = !!state.event;
    const viewingPast = state.viewEventId != null && state.viewEventId !== (state.event && state.event.id);
    const canEdit = active && !viewingPast;
    if (els.addPinBtn) els.addPinBtn.disabled = !canEdit;
    if (els.drawLineBtn) els.drawLineBtn.disabled = !canEdit;
    if (els.drawAreaBtn) els.drawAreaBtn.disabled = !canEdit;
    if (els.importBtn) els.importBtn.disabled = !canEdit;

    let text;
    if (viewingPast) {
      text = "Viewing: " + (state.viewEventName || "past event");
    } else if (state.event) {
      const un = state.eventInfo && state.eventInfo.unresolved;
      text = state.event.name + (un ? " · " + un + " open" : "");
    } else {
      const last = state.eventInfo && state.eventInfo.last;
      text = last ? "Event closed — start a new one" : "No event yet";
    }
    if (els.eventChipText) els.eventChipText.textContent = text;
    if (els.eventChip) {
      els.eventChip.classList.toggle("active", active && !viewingPast);
      els.eventChip.classList.toggle("viewing", !!viewingPast);
    }
  }

  function openEventPanel(mode) {
    renderEventPanel(mode || (state.event ? "current" : "start"));
    els.eventModal.hidden = false;
  }

  function closeEventModal() {
    if (els.eventModal) els.eventModal.hidden = true;
  }

  function panelButton(action, label, cls, arg) {
    return '<button class="btn tiny ' + (cls || "") + '" type="button" data-ev="' + action + '"' +
      (arg != null ? ' data-arg="' + esc(String(arg)) + '"' : "") + ">" + esc(label) + "</button>";
  }

  async function renderEventPanel(mode, data) {
    mode = mode || (state.event ? "current" : "start");
    els.eventModalTitle.textContent = "Events";
    const body = els.eventModalBody;

    if (mode === "current" && state.event) {
      const info = state.eventInfo || {};
      body.innerHTML =
        '<div class="ev-current">' +
        '<div class="ev-name">' + esc(state.event.name) + "</div>" +
        '<div class="ev-meta">Started ' + esc(fmtDateTime(state.event.started_at)) +
        (info.unresolved
          ? ' · <strong>' + info.unresolved + " unresolved</strong>"
          : " · all entries resolved") + "</div>" +
        (state.event.description
          ? '<div class="ev-desc">' + esc(state.event.description) + "</div>"
          : "") +
        '<div class="ev-actions">' +
        panelButton("stop", "Stop event…", "danger", state.event.id) +
        panelButton("timeline", "View timeline", "", state.event.id) +
        panelButton("list", "All events") +
        "</div>" +
        '<p class="ev-hint">Stopping an event requires every entry in it to be resolved first. The map and timeline are preserved.</p>' +
        "</div>";
      return;
    }

    if (mode === "start") {
      body.innerHTML =
        '<form id="event-start-form" novalidate>' +
        '<label class="field"><span>Event name</span>' +
        '<input id="ev-name" type="text" maxlength="200" placeholder="e.g. Ice Storm 2026" required></label>' +
        '<label class="field"><span>Description (optional)</span>' +
        '<textarea id="ev-desc" rows="2" maxlength="2000" placeholder="What is this activation for?"></textarea></label>' +
        '<label class="field"><span>Started by (optional)</span>' +
        '<input id="ev-by" type="text" maxlength="120" placeholder="Callsign or name"></label>' +
        '<div class="ev-actions">' +
        '<button class="btn primary" type="submit">Start event</button>' +
        panelButton("list", "All events") +
        "</div>" +
        '<p class="ev-hint">Starting an event begins a fresh map. Entries from previous events stay preserved with their timelines.</p>' +
        "</form>";
      const input = $("#ev-name");
      if (input) setTimeout(() => input.focus(), 40);
      return;
    }

    if (mode === "list") {
      let events;
      try {
        events = ((await api("api/events")) || {}).events || [];
      } catch (err) {
        body.innerHTML = '<p class="ev-hint">Could not load events: ' + esc(err.message) + "</p>";
        return;
      }
      let rows = "";
      events.forEach((ev) => {
        rows +=
          '<div class="ev-row">' +
          '<div class="ev-row-main">' +
          '<span class="ev-name">' + esc(ev.name) + "</span>" +
          '<span class="ev-dates">' + esc(fmtDateTime(ev.started_at)) +
          (ev.stopped_at ? " → " + esc(fmtDateTime(ev.stopped_at)) : " · active") + "</span>" +
          "</div>" +
          '<div class="ev-row-meta">' + ev.total + " entries · " + ev.unresolved + " unresolved</div>" +
          '<div class="ev-row-actions">' +
          (ev.active
            ? panelButton("stop", "Stop…", "danger", ev.id)
            : panelButton("view", "View map", "", ev.id)) +
          panelButton("timeline", "Timeline", "", ev.id) +
          "</div></div>";
      });
      body.innerHTML =
        '<div class="ev-actions head">' +
        (state.event ? "" : panelButton("start", "Start event…", "primary")) +
        (state.viewEventId != null ? panelButton("return", "Return to current view") : "") +
        "</div>" +
        (rows || '<p class="ev-hint">No events yet. Start the first one.</p>');
      return;
    }

    if (mode === "timeline") {
      const id = data && data.id;
      let payload;
      try {
        payload = await api("api/events/" + id + "/timeline");
      } catch (err) {
        body.innerHTML = '<p class="ev-hint">Could not load timeline: ' + esc(err.message) + "</p>";
        return;
      }
      const ev = payload.event;
      let items = "";
      (payload.timeline || []).forEach((t) => {
        const d = t.details || {};
        let detail = "";
        if (d.title) detail = d.title;
        if (d.count != null && t.action === "event_started") detail = d.count + " entries migrated";
        if (d.inserted != null) detail = d.inserted + " features imported";
        if (t.action === "event_stopped" && d.total != null) detail = d.total + " entries total";
        if (t.action === "event_started" && !detail) detail = d.name || "";
        items +=
          '<li class="tl-item tl-' + esc(t.action) + '">' +
          '<span class="tl-time">' + esc(fmtTimeShort(t.ts)) + "</span>" +
          '<span class="tl-action">' + esc(TL_LABEL[t.action] || t.action) + "</span>" +
          '<span class="tl-detail">' + esc(detail) + "</span>" +
          '<span class="tl-actor">' + esc(t.actor || "") + "</span>" +
          "</li>";
      });
      body.innerHTML =
        '<div class="ev-current">' +
        '<div class="ev-name">' + esc(ev.name) + "</div>" +
        '<div class="ev-meta">' + esc(fmtDateTime(ev.started_at)) +
        (ev.stopped_at ? " → " + esc(fmtDateTime(ev.stopped_at)) : " · active") + "</div>" +
        '<div class="ev-actions">' +
        panelButton("export", "Export archive (JSON)", "", id) +
        panelButton("list", "All events") +
        (state.event && state.event.id === id
          ? panelButton("stop", "Stop…", "danger", id)
          : !ev.stopped_at ? "" : panelButton("view", "View map", "", id)) +
        "</div>" +
        '<ol class="timeline">' +
        (items || '<li class="tl-item"><span class="tl-detail">No activity recorded.</span></li>') +
        "</ol>" +
        "</div>";
      return;
    }

    if (mode === "blocked") {
      const list = (data && data.unresolved) || [];
      let items = "";
      list.forEach((f) => {
        items +=
          '<li class="ev-unresolved" data-ev="locate" data-arg="' + f.id + '">' +
          '<span class="badge status-' + esc(f.status || "open") + '">' +
          esc(STATUS_LABEL[f.status] || "Open") + "</span>" +
          "<span>" + esc(f.title || "Untitled") + "</span>" +
          '<span class="ev-un-cat">' + esc((CATEGORY[f.category] || CATEGORY.note).label) + "</span>" +
          "</li>";
      });
      body.innerHTML =
        '<div class="ev-current">' +
        '<div class="ev-name">Cannot stop yet</div>' +
        '<div class="ev-meta">' + list.length + " " +
        (list.length === 1 ? "entry still needs" : "entries still need") + " to be resolved:</div>" +
        '<ul class="ev-unresolved-list">' + items + "</ul>" +
        '<p class="ev-hint">Click an entry to zoom to it. Set its status to “Resolved” (or delete it), then stop the event.</p>' +
        '<div class="ev-actions">' + panelButton("list", "Back to all events") + "</div>" +
        "</div>";
      return;
    }
  }

  async function startEventSubmit() {
    const nameEl = $("#ev-name");
    const name = nameEl ? nameEl.value.trim() : "";
    if (!name) { toast("Give the event a name first.", true); if (nameEl) nameEl.focus(); return; }
    const payload = { name: name };
    const desc = $("#ev-desc");
    if (desc && desc.value.trim()) payload.description = desc.value.trim();
    const by = $("#ev-by");
    if (by && by.value.trim()) payload.started_by = by.value.trim();
    try {
      await api("api/events", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      closeEventModal();
      state.viewEventId = null;
      state.viewEventName = "";
      await refreshFeatures({ silent: true, noToast: true });
      toast("Event “" + name + "” started — fresh map ready");
    } catch (err) {
      toast("Could not start event: " + err.message, true);
    }
  }

  async function stopEventFlow(id) {
    const ev = state.event && state.event.id === id ? state.event : null;
    const name = ev ? ev.name : "this event";
    if (!window.confirm(
      "Stop event “" + name + "”?\n\nIts map and timeline are saved. " +
      "Every entry must be resolved first.")) return;
    try {
      await api("api/events/" + id + "/stop", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      toast("Event “" + name + "” stopped. Timeline saved.");
      await refreshFeatures({ silent: true, noToast: true });
      openEventPanel();
    } catch (err) {
      if (err.data && err.data.unresolved) {
        renderEventPanel("blocked", { unresolved: err.data.unresolved });
      } else {
        toast("Could not stop event: " + err.message, true);
      }
    }
  }

  async function viewEventMap(id) {
    let evName = "";
    try {
      const t = await api("api/events/" + id + "/timeline");
      evName = t.event ? t.event.name : "";
    } catch (_) { /* name is cosmetic */ }
    state.viewEventId = id;
    state.viewEventName = evName;
    closeEventModal();
    await refreshFeatures({ silent: true, noToast: true });
    toast("Viewing “" + (evName || "past event") + "” — read-only");
  }

  async function returnToCurrent() {
    state.viewEventId = null;
    state.viewEventName = "";
    closeEventModal();
    await refreshFeatures({ silent: true, noToast: true });
  }

  async function exportEventArchive(id) {
    try {
      const [tl, fc] = await Promise.all([
        api("api/events/" + id + "/timeline"),
        api("api/features?event_id=" + id),
      ]);
      const archive = { event: tl.event, timeline: tl.timeline, features: fc };
      const blob = new Blob([JSON.stringify(archive, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "event-" + slugify(tl.event.name) + "-" + new Date().toISOString().slice(0, 10) + ".json";
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
      toast("Event archive exported");
    } catch (err) {
      toast("Could not export archive: " + err.message, true);
    }
  }

  function slugify(text) {
    return String(text || "event").toLowerCase().replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "").slice(0, 60) || "event";
  }

  function fmtDateTime(ts) {
    if (!ts) return "";
    const d = new Date(ts);
    if (isNaN(d.getTime())) return ts;
    return d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  }

  function fmtTimeShort(ts) {
    if (!ts) return "";
    const d = new Date(ts);
    if (isNaN(d.getTime())) return ts;
    const sameDay = new Date().toDateString() === d.toDateString();
    return d.toLocaleString(undefined, sameDay
      ? { hour: "2-digit", minute: "2-digit", second: "2-digit" }
      : { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  }

  /* ---------------- Rendering ---------------- */

  function buildCategoryChips() {
    els.categoryChips.innerHTML = "";
    CATEGORIES.forEach((key) => {
      const meta = CATEGORY[key];
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "cat-chip";
      btn.dataset.category = key;
      btn.setAttribute("aria-pressed", "true");
      btn.innerHTML =
        '<span class="swatch" style="background:' + meta.color + '"></span>' +
        '<span>' + meta.label + "</span>" +
        '<span class="count" data-count="' + key + '">0</span>';
      btn.addEventListener("click", () => {
        const pressed = btn.getAttribute("aria-pressed") !== "false";
        btn.setAttribute("aria-pressed", pressed ? "false" : "true");
        if (pressed) state.filters.categories.delete(key);
        else state.filters.categories.add(key);
        renderAll();
      });
      els.categoryChips.appendChild(btn);
    });
    els.legendNote.innerHTML = CATEGORIES.map((c) => {
      return '<span style="display:inline-block;margin-right:9px;white-space:nowrap"><span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:' +
        CATEGORY[c].color + ';margin-right:4px"></span>' + CATEGORY[c].label + "</span>";
    }).join("");
  }

  function filteredFeatures() {
    const f = state.filters;
    const text = f.text.trim().toLowerCase();
    return state.features
      .filter((feat) => {
        const p = feat.properties || {};
        if (!f.categories.has(p.category || "note")) return false;
        if (f.status && (p.status || "open") !== f.status) return false;
        if (f.severity && (p.severity || "") !== f.severity) return false;
        if (text) {
          const hay = [p.title, p.description, p.address, p.reporter, p.category, p.severity, p.status]
            .filter(Boolean).join(" ").toLowerCase();
          if (!hay.includes(text)) return false;
        }
        return true;
      })
      .sort((a, b) => String(b.properties.updated_at || "").localeCompare(String(a.properties.updated_at || "")));
  }

  function renderAll() {
    renderStats();
    renderList();
  }

  function renderStats() {
    const total = state.features.length;
    const open = state.features.filter((f) => (f.properties.status || "open") === "open").length;
    const damage = state.features.filter((f) => f.properties.category === "damage").length;
    els.statTotal.textContent = total;
    els.statOpen.textContent = open;
    els.statDamage.textContent = damage;

    const counts = {};
    state.features.forEach((f) => {
      const c = f.properties.category || "note";
      counts[c] = (counts[c] || 0) + 1;
    });
    CATEGORIES.forEach((c) => {
      const el = els.categoryChips.querySelector('[data-count="' + c + '"]');
      if (el) el.textContent = counts[c] || 0;
    });
  }

  function renderList() {
    const list = filteredFeatures();
    els.resultCount.textContent = list.length;
    els.featureList.innerHTML = "";
    els.emptyState.hidden = list.length !== 0;
    if (list.length === 0) {
      els.emptyState.textContent = state.features.length
        ? "No entries match these filters."
        : canEditNow()
          ? "No entries yet. Use “Pin”, “Line”, or “Area” to add the first one."
          : (state.event
            ? "No entries in this event yet."
            : "No active event. Start one from the button in the top bar.");
      return;
    }

    const frag = document.createDocumentFragment();
    list.forEach((feat) => {
      const p = feat.properties || {};
      const meta = CATEGORY[p.category] || CATEGORY.note;
      const li = document.createElement("li");
      li.className = "feature-item" + (p.id === state.selectedId ? " active" : "");
      li.style.setProperty("--item-color", meta.color);
      li.dataset.id = String(p.id);
      li.tabIndex = 0;
      li.setAttribute("role", "button");

      let badges = '<span class="badge status-' + esc(p.status || "open") + '">' + esc(STATUS_LABEL[p.status] || "Open") + "</span>";
      if (p.severity && p.severity !== "none") {
        badges += '<span class="badge sev-' + esc(p.severity) + '">' + esc(SEVERITY_LABEL[p.severity] || p.severity) + "</span>";
      }
      if (p.photo_url) badges += '<span class="badge">Photo</span>';

      li.innerHTML =
        '<div class="fi-top"><span class="fi-cat">' + esc(meta.label) + "</span>" +
        '<span class="fi-time">' + esc(relTime(p.updated_at)) + "</span></div>" +
        '<div class="fi-title">' + esc(p.title || "Untitled") + "</div>" +
        '<div class="fi-meta">' + badges + "</div>";

      const go = () => focusFeature(Number(p.id));
      li.addEventListener("click", go);
      li.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") { e.preventDefault(); go(); }
      });
      frag.appendChild(li);
    });
    els.featureList.appendChild(frag);
  }

  function setSelected(id) {
    state.selectedId = id == null ? null : Number(id);
    const map = state.map;
    if (map && map.getLayer("selected-line")) {
      const val = state.selectedId == null ? -1 : state.selectedId;
      const f = ["==", ["get", "id"], val];
      map.setFilter("selected-fill", ["all", f, ["==", ["geometry-type"], "Polygon"]]);
      map.setFilter("selected-line", ["all", f, ["in", ["geometry-type"], ["literal", ["LineString", "Polygon"]]]]);
      map.setFilter("selected-circle", ["all", f, ["==", ["geometry-type"], "Point"]]);
    }
    $$(".feature-item").forEach((el) => {
      el.classList.toggle("active", state.selectedId != null && Number(el.dataset.id) === state.selectedId);
    });
  }

  function focusFeature(id) {
    const feat = state.byId.get(Number(id));
    if (!feat) return;
    setSelected(id);
    const center = geometryCenter(feat.geometry);
    const map = state.map;
    if (!map) return;

    const zoom = Math.max(map.getZoom(), 14);
    map.flyTo({ center: center, zoom: zoom, speed: 1.4, essential: true });
    openPopup(feat, center);
    if (window.innerWidth <= 820) els.sidebar.classList.remove("open");
  }

  /* ---------------- Map interaction ---------------- */

  function onMapClick(e) {
    if (state.mode === "point") {
      stopMode();
      openForm({ geometry: { type: "Point", coordinates: [e.lngLat.lng, e.lngLat.lat] } });
      return;
    }
    if (state.mode === "line" || state.mode === "polygon") {
      const pt = [e.lngLat.lng, e.lngLat.lat];
      const px = e.point;
      if (state.lastClickPixel && Math.hypot(px.x - state.lastClickPixel.x, px.y - state.lastClickPixel.y) < 6) {
        return;
      }
      state.draft.push(pt);
      state.lastClickPixel = { x: px.x, y: px.y };
      updateDraft();
      return;
    }
    if (state.mode === "move" && state.movingId != null) {
      const feat = state.byId.get(Number(state.movingId));
      const target = [e.lngLat.lng, e.lngLat.lat];
      stopMode();
      if (!feat) return;
      moveFeature(feat, target);
      return;
    }

    const hits = state.map.queryRenderedFeatures(e.point, {
      layers: ["features-circle", "features-line", "features-fill"],
    });
    if (hits && hits.length) {
      const seen = new Set();
      let picked = null;
      for (const h of hits) {
        const id = Number(h.properties.id);
        if (!seen.has(id)) { seen.add(id); picked = state.byId.get(id); break; }
      }
      if (picked) {
        setSelected(picked.properties.id);
        openPopup(picked, [e.lngLat.lng, e.lngLat.lat]);
      }
    } else {
      state.popup.remove();
      setSelected(null);
    }
  }

  function onMapDblClick(e) {
    if (state.mode !== "line" && state.mode !== "polygon") return;
    e.preventDefault();
    finishDraw();
  }

  async function moveFeature(feat, target) {
    const payload = {
      type: "Feature",
      geometry: { type: feat.geometry.type, coordinates: target },
      properties: Object.assign({}, feat.properties),
    };
    try {
      await api("api/features/" + feat.properties.id, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      toast("Location updated");
      await refreshFeatures({ silent: true });
      focusFeature(feat.properties.id);
    } catch (err) {
      toast("Could not move entry: " + err.message, true);
    }
  }

  /* ---------------- Popup ---------------- */

  function openPopup(feat, lngLat) {
    if (!state.popup) return;
    state.popup.setLngLat(lngLat || geometryCenter(feat.geometry)).setHTML(popupHtml(feat)).addTo(state.map);
  }

  function popupHtml(feat) {
    const p = feat.properties || {};
    const meta = CATEGORY[p.category] || CATEGORY.note;
    const c = geometryCenter(feat.geometry);
    const rows = [];
    if (p.address) rows.push(["Location", p.address]);
    if (p.reporter) rows.push(["Reporter", p.reporter]);
    if (p.category === "damage") {
      if (p.structure_type) rows.push(["Structure", STRUCTURE_LABEL[p.structure_type] || p.structure_type]);
      if (p.occupancy) rows.push(["Occupancy", OCCUPANCY_LABEL[p.occupancy] || p.occupancy]);
      if (p.safety) rows.push(["Safety", SAFETY_LABEL[p.safety] || p.safety]);
      if (p.estimated_loss) rows.push(["Est. loss", p.estimated_loss]);
      if (p.assessment_team) rows.push(["Assessed by", p.assessment_team]);
    }

    let badges = '<span class="badge status-' + esc(p.status || "open") + '">' + esc(STATUS_LABEL[p.status] || "Open") + "</span>";
    if (p.severity) badges += '<span class="badge sev-' + esc(p.severity) + '">' + esc(SEVERITY_LABEL[p.severity] || p.severity) + "</span>";

    const editable = canEditNow();
    const actions = editable
      ? '<button class="btn primary" type="button" data-action="edit">Edit</button>' +
        (feat.geometry.type === "Point" ? '<button class="btn" type="button" data-action="move">Move</button>' : "") +
        '<button class="btn danger" type="button" data-action="delete">Delete</button>'
      : '<span class="popup-readonly">Read-only event</span>';

    return '<div class="popup" style="--popup-color:' + meta.color + '">' +
      '<div class="popup-head"><div class="popup-cat">' + esc(meta.label) + '</div>' +
      '<h3 class="popup-title">' + esc(p.title || "Untitled") + "</h3></div>" +
      '<div class="popup-body">' +
      '<div class="popup-badges">' + badges + "</div>" +
      (p.photo_url ? '<img class="popup-photo" loading="lazy" src="' + esc(p.photo_url) + '" alt="Photo for ' + esc(p.title || "entry") + '">' : "") +
      '<p class="popup-desc">' + esc(p.description || "") + "</p>" +
      (rows.length
        ? '<dl class="popup-meta">' + rows.map((r) => "<dt>" + esc(r[0]) + "</dt><dd>" + esc(r[1]) + "</dd>").join("") + "</dl>"
        : "") +
      '<div class="popup-coords">' + c[1].toFixed(5) + ", " + c[0].toFixed(5) + " · " + esc(relTime(p.updated_at)) + "</div>" +
      '<div class="popup-actions">' + actions + "</div></div></div>";
  }

  document.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-action]");
    if (!btn) return;
    const id = state.selectedId;
    if (id == null) return;
    const feat = state.byId.get(Number(id));
    if (!feat) return;
    const action = btn.dataset.action;
    if (action === "edit") { state.popup.remove(); openForm({ feature: feat }); }
    else if (action === "delete") { deleteFeature(feat); }
    else if (action === "move") {
      state.popup.remove();
      startMove(feat);
    }
  });

  /* ---------------- Form ---------------- */

  function openForm(opts) {
    opts = opts || {};
    state.editing = opts.feature || null;
    state.formGeometry = opts.feature ? opts.feature.geometry : opts.geometry;
    state.photoFile = null;
    state.photoRemoved = false;
    state.existingPhoto = "";

    const p = (opts.feature && opts.feature.properties) || {};
    els.modalTitle.textContent = opts.feature ? "Edit entry" : "New entry";
    els.fTitle.value = p.title || "";
    els.fCategory.value = p.category || "note";
    els.fStatus.value = p.status || "open";
    els.fSeverity.value = p.severity || "";
    els.fReporter.value = p.reporter || "";
    els.fAddress.value = p.address || "";
    els.fDescription.value = p.description || "";
    els.fStructure.value = p.structure_type || "";
    els.fOccupancy.value = p.occupancy || "";
    els.fSafety.value = p.safety || "";
    els.fLoss.value = p.estimated_loss || "";
    els.fTeam.value = p.assessment_team || "";
    els.fPhoto.value = "";
    els.formError.hidden = true;

    if (p.photo) state.existingPhoto = p.photo;
    else if (p.photo_url) {
      try { state.existingPhoto = decodeURIComponent(new URL(p.photo_url, location.href).pathname.split("/").pop()); }
      catch (_) { state.existingPhoto = ""; }
    }

    updatePhotoPreview(p.photo_url || "", p.photo ? "Current photo" : "Current photo");
    els.deleteBtn.hidden = !opts.feature;
    updateGeometryNote();
    updateDamageVisibility();
    els.modal.hidden = false;
    setTimeout(() => els.fTitle.focus(), 40);
  }

  function closeForm() {
    els.modal.hidden = true;
    state.editing = null;
    state.formGeometry = null;
    state.photoFile = null;
    state.photoRemoved = false;
    state.existingPhoto = "";
    els.fPhoto.value = "";
  }

  function updateGeometryNote() {
    const g = state.formGeometry;
    if (!g) { els.geometryNote.textContent = ""; els.coordsLine.textContent = ""; return; }
    const c = geometryCenter(g);
    let note = g.type;
    if (g.type === "Point") note = "Point";
    else if (g.type === "LineString") note = "Line · " + g.coordinates.length + " vertices";
    else if (g.type === "Polygon") note = "Area · " + (g.coordinates[0] ? g.coordinates[0].length - 1 : 0) + " vertices";
    els.geometryNote.textContent = note;
    els.coordsLine.textContent = "Center: " + c[1].toFixed(5) + ", " + c[0].toFixed(5);
  }

  function updateDamageVisibility() {
    const isDamage = els.fCategory.value === "damage";
    els.damageFields.hidden = !isDamage;
    els.fSeverity.closest(".field").style.opacity = "";
  }

  function updatePhotoPreview(url, label) {
    if (!url) {
      els.photoPreview.hidden = true;
      els.photoPreviewImg.removeAttribute("src");
      els.photoRemove.hidden = true;
      return;
    }
    els.photoPreview.hidden = false;
    els.photoPreviewImg.src = url;
    els.photoPreviewName.textContent = label || "Photo attached";
    els.photoRemove.hidden = false;
  }

  async function onPhotoChange() {
    const file = els.fPhoto.files && els.fPhoto.files[0];
    if (!file) return;
    if (!/^image\//.test(file.type)) {
      toast("Please choose an image file", true);
      els.fPhoto.value = "";
      return;
    }
    state.photoFile = file;
    state.photoRemoved = false;
    try {
      const dataUrl = await compressImage(file, 1600, 0.85);
      updatePhotoPreview(dataUrl, file.name + " (will upload on save)");
    } catch (err) {
      updatePhotoPreview(URL.createObjectURL(file), file.name);
    }
  }

  function removePhoto() {
    state.photoFile = null;
    state.photoRemoved = true;
    state.existingPhoto = "";
    els.fPhoto.value = "";
    updatePhotoPreview("", "");
  }

  async function submitForm(e) {
    e.preventDefault();
    if (!state.formGeometry) { showFormError("No geometry is attached to this entry."); return; }
    const title = els.fTitle.value.trim();
    if (!title) { showFormError("Add a title so the team knows what this is."); els.fTitle.focus(); return; }

    els.saveBtn.disabled = true;
    els.saveBtn.textContent = "Saving…";
    els.formError.hidden = true;

    try {
      let photoName = state.photoRemoved ? "" : state.existingPhoto;
      if (state.photoFile) {
        const dataUrl = await compressImage(state.photoFile, 1600, 0.85);
        const uploaded = await api("api/photos", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ data_url: dataUrl, name: state.photoFile.name }),
        });
        photoName = uploaded.name;
      }

      const props = {
        title: title,
        category: els.fCategory.value,
        status: els.fStatus.value,
        severity: els.fSeverity.value,
        description: els.fDescription.value.trim(),
        address: els.fAddress.value.trim(),
        reporter: els.fReporter.value.trim(),
        photo: photoName,
        structure_type: els.fStructure.value,
        occupancy: els.fOccupancy.value,
        safety: els.fSafety.value,
        estimated_loss: els.fLoss.value.trim(),
        assessment_team: els.fTeam.value.trim(),
      };
      Object.keys(props).forEach((k) => { if (props[k] === "") delete props[k]; });

      const payload = { type: "Feature", geometry: state.formGeometry, properties: props };
      let saved;
      if (state.editing) {
        saved = await api("api/features/" + state.editing.properties.id, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
      } else {
        saved = await api("api/features", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
      }

      closeForm();
      await refreshFeatures({ silent: true });
      if (saved && saved.properties) {
        setSelected(saved.properties.id);
        if (saved.geometry.type === "Point") {
          openPopup(saved, geometryCenter(saved.geometry));
        } else {
          fitGeometry(saved.geometry);
          toast("Saved “" + (saved.properties.title || "entry") + "”");
        }
      }
    } catch (err) {
      showFormError(err.message || "Could not save this entry.");
    } finally {
      els.saveBtn.disabled = false;
      els.saveBtn.textContent = "Save";
    }
  }

  function showFormError(msg) {
    els.formError.textContent = msg;
    els.formError.hidden = false;
  }

  async function deleteFeature(feat) {
    if (!ensureEditable()) return;
    const title = (feat.properties && feat.properties.title) || "this entry";
    if (!window.confirm("Delete “" + title + "”? This cannot be undone.")) return;
    try {
      await api("api/features/" + feat.properties.id, { method: "DELETE" });
      if (state.popup) state.popup.remove();
      setSelected(null);
      closeForm();
      await refreshFeatures({ silent: true });
      toast("Entry deleted");
    } catch (err) {
      toast("Could not delete: " + err.message, true);
    }
  }

  /* ---------------- Drawing ---------------- */

  function startPointMode() {
    if (!state.map) return;
    if (!ensureEditable()) return;
    stopMode();
    state.mode = "point";
    els.drawHint.hidden = false;
    els.drawHintText.textContent = "Click the map to place the pin.";
    els.drawFinish.hidden = true;
    els.map.style.cursor = "crosshair";
    if (window.innerWidth <= 820) els.sidebar.classList.remove("open");
  }

  function startDrawMode(kind) {
    if (!state.map) return;
    if (!ensureEditable()) return;
    stopMode();
    state.mode = kind;
    state.draft = [];
    state.lastClickPixel = null;
    els.drawHint.hidden = false;
    els.drawHintText.textContent = kind === "line"
      ? "Click to add line points. Double-click or Finish to complete."
      : "Click to outline the area. Double-click or Finish to complete.";
    els.drawFinish.hidden = false;
    state.map.doubleClickZoom.disable();
    state.map.getCanvas().style.cursor = "crosshair";
    updateDraft();
    if (window.innerWidth <= 820) els.sidebar.classList.remove("open");
  }

  function startMove(feat) {
    if (!ensureEditable()) return;
    stopMode();
    state.mode = "move";
    state.movingId = feat.properties.id;
    els.drawHint.hidden = false;
    els.drawHintText.textContent = "Click the new location for “" + (feat.properties.title || "entry") + "”.";
    els.drawFinish.hidden = true;
    state.map.getCanvas().style.cursor = "crosshair";
  }

  function stopMode() {
    state.mode = null;
    state.movingId = null;
    state.draft = [];
    state.lastClickPixel = null;
    els.drawHint.hidden = true;
    els.drawFinish.hidden = false;
    if (state.map) {
      state.map.doubleClickZoom.enable();
      state.map.getCanvas().style.cursor = "";
      const src = state.map.getSource("draft");
      if (src) src.setData({ type: "FeatureCollection", features: [] });
    }
  }

  function updateDraft() {
    const map = state.map;
    if (!map || !map.getSource("draft")) return;
    const features = [];
    const pts = state.draft;
    if (pts.length) {
      features.push({
        type: "Feature",
        properties: {},
        geometry: { type: "Point", coordinates: pts[pts.length - 1] },
      });
      pts.forEach((c) => features.push({ type: "Feature", properties: {}, geometry: { type: "Point", coordinates: c } }));
      if (pts.length >= 2) {
        features.push({
          type: "Feature",
          properties: {},
          geometry: { type: "LineString", coordinates: pts.slice() },
        });
      }
      if (state.mode === "polygon" && pts.length >= 3) {
        features.push({
          type: "Feature",
          properties: {},
          geometry: { type: "Polygon", coordinates: [pts.concat([pts[0]])] },
        });
      }
    }
    map.getSource("draft").setData({ type: "FeatureCollection", features: features });
  }

  function finishDraw() {
    if (state.mode !== "line" && state.mode !== "polygon") return;
    const pts = state.draft.slice();
    const min = state.mode === "line" ? 2 : 3;
    if (pts.length < min) {
      toast(state.mode === "line" ? "A line needs at least 2 points." : "An area needs at least 3 points.", true);
      return;
    }
    let geometry;
    if (state.mode === "line") {
      geometry = { type: "LineString", coordinates: pts };
    } else {
      const ring = pts.concat([[pts[0][0], pts[0][1]]]);
      geometry = { type: "Polygon", coordinates: [ring] };
    }
    const kind = state.mode;
    stopMode();
    openForm({ geometry: geometry, kind: kind });
  }

  /* ---------------- UI bindings ---------------- */

  function bindUi() {
    els.sidebarToggle.addEventListener("click", () => {
      const open = els.sidebar.classList.toggle("open");
      els.sidebarToggle.setAttribute("aria-expanded", String(open));
    });

    els.addPinBtn.addEventListener("click", startPointMode);
    els.drawLineBtn.addEventListener("click", () => {
      if (state.mode === "line") stopMode(); else startDrawMode("line");
    });
    els.drawAreaBtn.addEventListener("click", () => {
      if (state.mode === "polygon") stopMode(); else startDrawMode("polygon");
    });

    els.drawFinish.addEventListener("click", finishDraw);
    els.drawCancel.addEventListener("click", stopMode);

    els.search.addEventListener("input", () => {
      state.filters.text = els.search.value;
      els.searchClear.hidden = !els.search.value;
      renderList();
    });
    els.searchClear.addEventListener("click", () => {
      els.search.value = "";
      state.filters.text = "";
      els.searchClear.hidden = true;
      renderList();
      els.search.focus();
    });

    els.filterStatus.addEventListener("change", () => { state.filters.status = els.filterStatus.value; renderList(); });
    els.filterSeverity.addEventListener("change", () => { state.filters.severity = els.filterSeverity.value; renderList(); });
    els.resetFilters.addEventListener("click", () => {
      state.filters.categories = new Set(CATEGORIES);
      state.filters.status = "";
      state.filters.severity = "";
      state.filters.text = "";
      els.filterStatus.value = "";
      els.filterSeverity.value = "";
      els.search.value = "";
      els.searchClear.hidden = true;
      $$(".cat-chip").forEach((b) => b.setAttribute("aria-pressed", "true"));
      renderAll();
    });

    els.refreshBtn.addEventListener("click", () => refreshFeatures({}));

    els.menuBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const open = els.menuPanel.hidden;
      els.menuPanel.hidden = !open;
      els.menuBtn.setAttribute("aria-expanded", String(open));
    });
    els.menuPanel.addEventListener("click", (e) => e.stopPropagation());
    document.addEventListener("click", () => {
      if (!els.menuPanel.hidden) {
        els.menuPanel.hidden = true;
        els.menuBtn.setAttribute("aria-expanded", "false");
      }
    });

    els.fitBtn.addEventListener("click", () => {
      els.menuPanel.hidden = true;
      fitAll();
    });

    els.importBtn.addEventListener("click", () => {
      els.menuPanel.hidden = true;
      els.importFile.value = "";
      els.importFile.click();
    });
    els.importFile.addEventListener("change", importFile);

    els.exportBtn.addEventListener("click", () => {
      els.menuPanel.hidden = true;
      exportGeoJson();
    });

    els.toggleCounty.addEventListener("change", () => {
      if (state.map && state.map.getLayer("county-outline")) {
        state.map.setLayoutProperty("county-outline", "visibility", els.toggleCounty.checked ? "visible" : "none");
      }
    });
    els.toggleLabels.addEventListener("change", () => {
      if (state.map && state.map.getLayer("features-label")) {
        state.map.setLayoutProperty("features-label", "visibility", els.toggleLabels.checked ? "visible" : "none");
      }
    });

    els.eventChip.addEventListener("click", () => openEventPanel());
    els.eventsBtn.addEventListener("click", () => {
      els.menuPanel.hidden = true;
      els.menuBtn.setAttribute("aria-expanded", "false");
      openEventPanel("list");
    });
    els.eventModalClose.addEventListener("click", closeEventModal);
    $$("[data-close-event-modal]").forEach((el) => el.addEventListener("click", closeEventModal));
    els.eventModalBody.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-ev]");
      if (!btn) return;
      const arg = btn.dataset.arg;
      const action = btn.dataset.ev;
      if (action === "stop") stopEventFlow(Number(arg));
      else if (action === "timeline") renderEventPanel("timeline", { id: Number(arg) });
      else if (action === "list") renderEventPanel("list");
      else if (action === "start") renderEventPanel("start");
      else if (action === "view") viewEventMap(Number(arg));
      else if (action === "return") returnToCurrent();
      else if (action === "export") exportEventArchive(Number(arg));
      else if (action === "locate") {
        closeEventModal();
        focusFeature(Number(arg));
      }
    });
    els.eventModalBody.addEventListener("submit", (e) => {
      if (e.target && e.target.id === "event-start-form") {
        e.preventDefault();
        startEventSubmit();
      }
    });

    // Form
    els.fCategory.addEventListener("change", updateDamageVisibility);
    els.fPhoto.addEventListener("change", onPhotoChange);
    els.photoRemove.addEventListener("click", removePhoto);
    els.featureForm.addEventListener("submit", submitForm);
    els.modalClose.addEventListener("click", closeForm);
    els.cancelBtn.addEventListener("click", closeForm);
    $$("[data-close-modal]").forEach((el) => el.addEventListener("click", closeForm));
    els.deleteBtn.addEventListener("click", () => {
      if (state.editing) deleteFeature(state.editing);
    });

    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        if (!els.eventModal.hidden) { closeEventModal(); return; }
        if (!els.modal.hidden) { closeForm(); return; }
        if (!els.menuPanel.hidden) { els.menuPanel.hidden = true; return; }
        if (state.mode) { stopMode(); return; }
        if (state.popup) state.popup.remove();
      }
      if (e.key === "Enter" && !els.modal.hidden) {
        if (e.target && (e.target.tagName === "TEXTAREA" || e.target.type === "file")) return;
      }
      if (e.key === "Enter" && state.mode && (state.mode === "line" || state.mode === "polygon")) {
        finishDraw();
      }
    });

    els.map.addEventListener("contextmenu", (e) => {
      // Keep right-click for future context actions; suppress browser menu while drawing.
      if (state.mode) e.preventDefault();
    });
  }

  /* ---------------- Fit / import / export ---------------- */

  function fitAll() {
    const feats = filteredFeatures();
    if (!feats.length) { toast("No entries to zoom to", true); return; }
    const bounds = new maplibregl.LngLatBounds();
    feats.forEach((f) => extendBounds(bounds, f.geometry));
    if (bounds.isEmpty()) { toast("No locatable entries", true); return; }
    state.map.fitBounds(bounds, { padding: { top: 60, bottom: 60, left: 60, right: 60 }, maxZoom: 15, duration: 800 });
  }

  function fitGeometry(geometry) {
    const bounds = new maplibregl.LngLatBounds();
    extendBounds(bounds, geometry);
    if (!bounds.isEmpty()) {
      state.map.fitBounds(bounds, { padding: 70, maxZoom: 16, duration: 700 });
    }
  }

  async function importFile() {
    if (!ensureEditable()) return;
    const file = els.importFile.files && els.importFile.files[0];
    if (!file) return;
    try {
      const text = await file.text();
      const data = JSON.parse(text);
      const result = await api("api/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data),
      });
      await refreshFeatures({ silent: true });
      const errCount = (result.errors || []).length;
      toast("Imported " + result.inserted + " feature" + (result.inserted === 1 ? "" : "s") +
        (errCount ? " (" + errCount + " skipped)" : ""));
    } catch (err) {
      toast("Import failed: " + err.message, true);
    }
  }

  async function exportGeoJson() {
    try {
      const res = await fetch("api/export.geojson");
      if (!res.ok) throw new Error("Export failed (" + res.status + ")");
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "linn-county-field-map-" + new Date().toISOString().slice(0, 10) + ".geojson";
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
      toast("GeoJSON exported");
    } catch (err) {
      toast("Could not export: " + err.message, true);
    }
  }

  /* ---------------- Helpers ---------------- */

  function geometryCenter(geometry) {
    if (!geometry) return [-91.62, 42.03];
    if (geometry.type === "Point") return geometry.coordinates.slice(0, 2);
    const coords = flattenCoords(geometry.coordinates);
    if (!coords.length) return [-91.62, 42.03];
    let x = 0, y = 0;
    coords.forEach((c) => { x += c[0]; y += c[1]; });
    return [x / coords.length, y / coords.length];
  }

  function flattenCoords(obj, out) {
    out = out || [];
    if (!Array.isArray(obj)) return out;
    if (typeof obj[0] === "number" && typeof obj[1] === "number") { out.push(obj); return out; }
    obj.forEach((item) => flattenCoords(item, out));
    return out;
  }

  function extendBounds(bounds, geometry) {
    if (!geometry) return;
    flattenCoords(geometry.coordinates).forEach((c) => bounds.extend([c[0], c[1]]));
  }

  function esc(value) {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  function relTime(value) {
    if (!value) return "—";
    const t = value instanceof Date ? value.getTime() : Date.parse(value);
    if (!Number.isFinite(t)) return "—";
    const diff = Date.now() - t;
    const min = Math.round(diff / 60000);
    if (min < 1) return "just now";
    if (min < 60) return min + "m ago";
    const hr = Math.round(min / 60);
    if (hr < 24) return hr + "h ago";
    const day = Math.round(hr / 24);
    if (day < 7) return day + "d ago";
    return new Date(t).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
  }

  function toast(message, isError) {
    els.toast.textContent = message;
    els.toast.classList.toggle("err", !!isError);
    els.toast.hidden = false;
    clearTimeout(toast._timer);
    toast._timer = setTimeout(() => { els.toast.hidden = true; }, 3800);
  }

  function showFatal(message) {
    if (els.loading) {
      els.loading.classList.remove("gone");
      els.loading.style.display = "flex";
      els.loading.innerHTML = '<div style="max-width:520px;padding:20px;text-align:center;line-height:1.6;white-space:pre-wrap">' +
        esc(message) + "</div>";
    }
  }

  async function compressImage(file, maxDim, quality) {
    const dataUrl = await readFileAsDataUrl(file);
    if (file.size < 450 * 1024 && /jpe?g|png|webp/i.test(file.type)) {
      return dataUrl;
    }
    const img = await loadImage(dataUrl);
    let { width, height } = img;
    const scale = Math.min(1, maxDim / Math.max(width, height));
    width = Math.round(width * scale);
    height = Math.round(height * scale);
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    ctx.drawImage(img, 0, 0, width, height);
    return canvas.toDataURL("image/jpeg", quality);
  }

  function readFileAsDataUrl(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(new Error("Could not read the selected file"));
      reader.readAsDataURL(file);
    });
  }

  function loadImage(src) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error("Could not decode image"));
      img.src = src;
    });
  }

  function registerServiceWorker() {
    // Mark this shell version so the self-repair snippet in index.html knows
    // that this browser is running current code.
    try { localStorage.setItem("eiednMapShellVersion", "4"); } catch (_) { /* ignore */ }
    if (!("serviceWorker" in navigator)) return;
    if (!/^https?:$/.test(location.protocol)) return;
    const hadController = !!navigator.serviceWorker.controller;
    let reloading = false;
    // When a newer service worker takes control, load once more so the first
    // visit after an update actually runs the new app.js instead of the copy
    // the previous worker had cached.
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (!hadController || reloading) return;
      reloading = true;
      window.location.reload();
    });
    window.addEventListener("load", () => {
      navigator.serviceWorker.register("sw.js", { updateViaCache: "none" })
        .then((reg) => reg.update().catch(() => {}))
        .catch(() => { /* SW is optional */ });
    });
  }

  // Expose a couple of helpers for debugging from the browser console.
  window.EIEDNMap = { state, fitAll, refresh: refreshFeatures };
})();
