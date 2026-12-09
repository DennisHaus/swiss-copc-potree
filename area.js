/*
 * Swiss LiDAR Viewer - drawn area (polygon on the map)
 *
 * Click points on the small map to outline an area; finish by clicking the
 * first point again, double-clicking or pressing Enter (Esc cancels,
 * Backspace removes the last point). The polygon is kept in LV95 and used
 * as an extent:
 *
 *   3 Topography   contour lines and raster downloads are clipped to it,
 *                  meshes use its bounding box
 *   5 Water        the analysis runs on its bounding box
 *   Find tiles     lists the swissSURFACE3D tiles that touch it
 *
 * The polygon is remembered in this browser (localStorage, if allowed).
 *
 * window.swissArea: polygon(), bbox(), contains(e, n), mask(...), onChange(cb)
 */

(function () {
    "use strict";

    const el = id => document.getElementById(id);
    const STORE = "swiss-lidar-viewer.area";
    const state = { ring: null, layer: null, drawing: null, listeners: [] };

    const toLatLng = ([e, n]) => { const [lon, lat] = proj4("EPSG:2056", "EPSG:4326", [e, n]); return [lat, lon]; };
    const toLV95 = ll => proj4("EPSG:4326", "EPSG:2056", [ll.lng, ll.lat]);

    /* ============================================================
       GEOMETRY (pure)
       ============================================================ */

    function ringArea(r) {
        let s = 0;
        for (let i = 0, j = r.length - 1; i < r.length; j = i++) s += (r[j][0] - r[i][0]) * (r[j][1] + r[i][1]);
        return Math.abs(s / 2);
    }

    function bboxOf(r) {
        const b = { minE: Infinity, minN: Infinity, maxE: -Infinity, maxN: -Infinity };
        for (const [e, n] of r) { if (e < b.minE) b.minE = e; if (e > b.maxE) b.maxE = e; if (n < b.minN) b.minN = n; if (n > b.maxN) b.maxN = n; }
        return b;
    }

    function contains(r, e, n) {
        let inside = false;
        for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
            const [xi, yi] = r[i], [xj, yj] = r[j];
            if ((yi > n) !== (yj > n) && e < (xj - xi) * (n - yi) / (yj - yi) + xi) inside = !inside;
        }
        return inside;
    }

    /*
     * Cells outside the polygon -> NaN. Grid: z row-major, row 0 = south,
     * cell centres at x0 + i*res, y0 + j*res. Scanline fill: per row the
     * polygon's crossings, cells between pairs are inside.
     */
    function maskGrid(z, nx, ny, x0, y0, res, r) {
        const xs = [];
        let outside = 0;
        for (let j = 0; j < ny; j++) {
            const y = y0 + j * res;
            xs.length = 0;
            for (let a = 0, b = r.length - 1; a < r.length; b = a++) {
                const [xa, ya] = r[a], [xb, yb] = r[b];
                if ((ya > y) !== (yb > y)) xs.push(xa + (y - ya) * (xb - xa) / (yb - ya));
            }
            xs.sort((p, q) => p - q);
            let i = 0;
            const row = j * nx;
            for (let k = 0; k <= xs.length; k += 2) {
                // [i, start) is outside
                const start = k < xs.length ? Math.max(0, Math.min(nx, Math.ceil((xs[k] - x0) / res))) : nx;
                for (; i < start; i++) { z[row + i] = NaN; outside++; }
                if (k + 1 < xs.length) i = Math.max(i, Math.min(nx, Math.floor((xs[k + 1] - x0) / res) + 1));
            }
        }
        return outside;
    }

    /* ============================================================
       STATE
       ============================================================ */

    function setRing(ring, save = true) {
        state.ring = ring && ring.length >= 3 ? ring.map(([e, n]) => [Math.round(e * 100) / 100, Math.round(n * 100) / 100]) : null;
        if (save) {
            try {
                if (state.ring) localStorage.setItem(STORE, JSON.stringify(state.ring));
                else localStorage.removeItem(STORE);
            } catch (error) { /* private mode */ }
        }
        drawLayer();
        describe();
        for (const cb of state.listeners) { try { cb(state.ring); } catch (error) { console.warn(error); } }
    }

    function describe() {
        const out = el("area-info");
        if (el("area-clear")) el("area-clear").disabled = !state.ring;
        if (el("area-tiles")) el("area-tiles").disabled = !state.ring;
        if (el("area-zoom")) el("area-zoom").disabled = !state.ring;
        if (!out) return;
        if (!state.ring) {
            out.textContent = "No area drawn. Draw one to use it as an extent in 3 Topography and 5 Water.";
            return;
        }
        const b = bboxOf(state.ring), a = ringArea(state.ring);
        out.textContent = `Area: ${a >= 1e6 ? (a / 1e6).toFixed(2) + " km²" : a >= 1e4 ? (a / 1e4).toFixed(2) + " ha" : Math.round(a) + " m²"}, ` +
            `${state.ring.length} points, ${Math.round(b.maxE - b.minE)} × ${Math.round(b.maxN - b.minN)} m ` +
            `(E ${Math.round(b.minE)}–${Math.round(b.maxE)}, N ${Math.round(b.minN)}–${Math.round(b.maxN)}). ` +
            "Choose “Drawn area” as the extent in 3 Topography or 5 Water.";
    }

    /* ============================================================
       MAP
       ============================================================ */

    function drawLayer() {
        if (typeof map === "undefined" || !map || typeof L === "undefined") return;
        if (state.layer) { map.removeLayer(state.layer); state.layer = null; }
        if (!state.ring) return;
        state.layer = L.polygon(state.ring.map(toLatLng), {
            color: "#ff9a1f", weight: 2, fillColor: "#ff9a1f", fillOpacity: 0.08, interactive: false
        }).addTo(map);
    }

    function startDrawing() {
        if (typeof map === "undefined" || !map) return;
        if (state.drawing) { stopDrawing(false); return; }
        const pts = [];
        const line = L.polyline([], { color: "#ff9a1f", weight: 2, dashArray: "5 4", interactive: false }).addTo(map);
        const rubber = L.polyline([], { color: "#ff9a1f", weight: 1, opacity: 0.7, interactive: false }).addTo(map);
        const markers = L.layerGroup().addTo(map);
        const overlay = map.getPane("overlayPane");
        const d = state.drawing = { pts, line, rubber, markers, overlay };

        const redraw = () => {
            line.setLatLngs(pts);
            markers.clearLayers();
            pts.forEach((p, k) => L.circleMarker(p, {
                radius: k === 0 ? 6 : 4, color: "#ff9a1f", weight: 2, fillColor: k === 0 ? "#ff9a1f" : "#000", fillOpacity: 1, interactive: false
            }).addTo(markers));
            if (el("area-draw")) el("area-draw").textContent = pts.length >= 3 ? "Finish area (or click the first point)" : "Cancel drawing";
        };
        const nearFirst = latlng => {
            if (pts.length < 3) return false;
            const a = map.latLngToContainerPoint(pts[0]), b = map.latLngToContainerPoint(latlng);
            return Math.hypot(a.x - b.x, a.y - b.y) < 10;
        };
        d.onClick = ev => {
            if (nearFirst(ev.latlng)) { stopDrawing(true); return; }
            pts.push(ev.latlng);
            redraw();
        };
        d.onMove = ev => rubber.setLatLngs(pts.length ? [pts[pts.length - 1], ev.latlng, ...(pts.length >= 2 ? [pts[0]] : [])] : []);
        d.onDbl = ev => { L.DomEvent.stop(ev); if (pts.length >= 3) stopDrawing(true); };
        d.onKey = ev => {
            if (ev.key === "Escape") stopDrawing(false);
            else if (ev.key === "Enter" && pts.length >= 3) stopDrawing(true);
            else if (ev.key === "Backspace" && pts.length && !/input|textarea|select/i.test(document.activeElement?.tagName || "")) { pts.pop(); redraw(); ev.preventDefault(); }
        };

        // clicks go to the map, not to the tile outlines or other overlays
        d.pointer = overlay.style.pointerEvents;
        overlay.style.pointerEvents = "none";
        d.dblZoom = map.doubleClickZoom.enabled();
        map.doubleClickZoom.disable();
        map.on("click", d.onClick);
        map.on("mousemove", d.onMove);
        map.on("dblclick", d.onDbl);
        document.addEventListener("keydown", d.onKey);
        map.getContainer().style.cursor = "crosshair";
        if (el("area-draw")) el("area-draw").textContent = "Cancel drawing";
        if (el("area-info")) el("area-info").textContent = "Click points on the map. Finish with a click on the first point, a double-click or Enter. Esc cancels, Backspace removes the last point.";
    }

    function stopDrawing(keep) {
        const d = state.drawing;
        if (!d) return;
        state.drawing = null;
        map.off("click", d.onClick);
        map.off("mousemove", d.onMove);
        map.off("dblclick", d.onDbl);
        document.removeEventListener("keydown", d.onKey);
        d.overlay.style.pointerEvents = d.pointer || "";
        if (d.dblZoom) map.doubleClickZoom.enable();
        map.getContainer().style.cursor = "";
        for (const l of [d.line, d.rubber, d.markers]) map.removeLayer(l);
        if (el("area-draw")) el("area-draw").textContent = "Draw area";
        // a double-click also adds its two clicks: drop points closer than 3 px to the previous one
        const pts = [];
        for (const p of d.pts) {
            const q = pts[pts.length - 1];
            if (q) { const a = map.latLngToContainerPoint(q), b = map.latLngToContainerPoint(p); if (Math.hypot(a.x - b.x, a.y - b.y) < 3) continue; }
            pts.push(p);
        }
        if (keep && pts.length >= 3) setRing(pts.map(toLV95));
        else describe();
    }

    function zoomTo() {
        if (!state.ring || typeof map === "undefined" || !map) return;
        map.fitBounds(L.latLngBounds(state.ring.map(toLatLng)).pad(0.15));
    }

    async function findTiles() {
        if (!state.ring || typeof findTilesFromMap !== "function") return;
        zoomTo();
        await new Promise(r => setTimeout(r, 400));
        await findTilesFromMap();
    }

    /* ============================================================
       INIT
       ============================================================ */

    function init() {
        el("area-draw")?.addEventListener("click", startDrawing);
        el("area-clear")?.addEventListener("click", () => setRing(null));
        el("area-zoom")?.addEventListener("click", zoomTo);
        el("area-tiles")?.addEventListener("click", () => findTiles().catch(error => console.warn("[area]", error)));
        let saved = null;
        try { saved = JSON.parse(localStorage.getItem(STORE) || "null"); } catch (error) { saved = null; }
        // the map is created by app.js; wait for it
        const ready = () => {
            if (typeof map !== "undefined" && map) {
                if (Array.isArray(saved) && saved.length >= 3) setRing(saved, false); else describe();
                return true;
            }
            return false;
        };
        if (!ready()) { const t = setInterval(() => { if (ready()) clearInterval(t); }, 500); }
    }

    if (typeof document !== "undefined" && document.addEventListener) {
        if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
        else init();
    }

    window.swissArea = {
        polygon: () => state.ring,
        bbox: () => (state.ring ? bboxOf(state.ring) : null),
        contains: (e, n) => !!state.ring && contains(state.ring, e, n),
        mask: (z, nx, ny, x0, y0, res) => (state.ring ? maskGrid(z, nx, ny, x0, y0, res, state.ring) : 0),
        onChange: cb => state.listeners.push(cb),
        set: ring => setRing(ring),
        _test: { ringArea, bboxOf, contains, maskGrid }
    };
})();
