/*
 * Swiss LiDAR Viewer - 5.6 River network (Gewässernetz)
 *
 * Vector water network from the federal geodata API (api3.geo.admin.ch):
 *
 *   swissTLM3D Gewässernetz   rivers and streams, lake outlines, lake axes,
 *                             dry channels, pressure tunnels (swisstopo,
 *                             about 1:10 000). Stream order (Strahler) is
 *                             computed here from the network, using the
 *                             digitising direction (downstream).
 *   BAFU Flussordnungszahlen  the official Strahler order on the 1:25 000
 *                             network (attribute floz).
 *
 * Two ways to choose what is loaded:
 *   Area     everything in the selected tile, drawn area (clipped at the
 *            polygon), print area or map view; up to 30 × 30 km.
 *   River    one river by name (swissTLM3D), optionally with all its
 *            tributaries upstream. The river is followed box by box, and the
 *            boxes grow wherever a tributary starts at their edge, so only
 *            the catchment is loaded (up to about 2500 km² of boxes).
 *
 * Features are fetched with the identify service in 2.5 km boxes, 200 per
 * page; boxes are cached, so a larger extent only fetches what is new.
 *
 * Heights (for the 3D view and 3D DXF / Rhino) come from the swisstopo
 * profile service (swissALTI3D 2 m, "DTM2"), 5000 points per request.
 *
 * Export in LV95 (absolute, or local origin with "Local origin" in 3.1):
 *   Rhino .3dm  polylines on layers per type / stream order, with print widths
 *   DXF         3D polylines on the terrain or flat; layers per type / order
 *   SVG         plan at a chosen scale, stroke width per stream order
 *   GeoJSON     LineStrings with name, type, GWL number, stream order, height
 */

(function () {
    "use strict";

    const el = id => document.getElementById(id);
    const info = t => { if (el("riv-info")) el("riv-info").textContent = t; };
    const status = t => { if (typeof setStatus === "function") setStatus(t); };

    const API = "https://api3.geo.admin.ch/rest/services/api/MapServer";
    const PROFILE = "https://api3.geo.admin.ch/rest/services/profile.json";
    const SOURCES = {
        tlm: { layer: "ch.swisstopo.swisstlm3d-gewaessernetz", label: "swissTLM3D Gewässernetz © swisstopo" },
        floz: { layer: "ch.bafu.flussordnungszahlen-strahler", label: "Flussordnungszahlen (Strahler) © BAFU" }
    };
    // swissTLM3D objektart (codes from the geo.admin.ch feature popups)
    const TYPES = {
        3: "Druckstollen", 4: "Fliessgewässer", 6: "Seeachse", 7: "Trockenrinne", 100: "Insel", 101: "See"
    };
    const DXF_TYPE = { 3: "DRUCKSTOLLEN", 6: "SEEACHSE", 7: "TROCKENRINNE", 100: "INSEL", 101: "SEE" };
    const NETWORK = new Set([4, 6]);                 // edges used for stream order and tracing
    const BOX = 2500;                                // m, fetch box
    const PAGE = 200;
    const MAX_AREA_KM2 = 900;                        // area mode
    const MAX_TRACE_KM2 = 2500;                      // boxes loaded for a river + tributaries
    const MAX_HEIGHT_POINTS = 400000;

    const boxCache = new Map();                      // "layer|i|j" -> Promise<feature[]>
    const typeNames = TYPES;
    const state = { busy: false, result: null, map: null, scene: null, group: null, cloudSeen: undefined };

    /* ============================================================
       FETCHING
       ============================================================ */

    async function getJson(url, tries = 3) {
        for (let k = 0; ; k++) {
            try {
                const r = await fetch(url);
                if (!r.ok) throw new Error(`HTTP ${r.status}`);
                return await r.json();
            } catch (error) {
                if (k + 1 >= tries) throw error;
                await new Promise(res => setTimeout(res, 400 * (k + 1)));
            }
        }
    }

    function normalise(f, source) {
        const p = f.properties || f.attributes || {};
        const g = f.geometry || {};
        const lines = g.type === "LineString" ? [g.coordinates] : g.type === "MultiLineString" ? g.coordinates : [];
        return {
            id: String(f.id ?? f.featureId),
            type: source === "tlm" ? Number(p.objektart) : 4,
            name: (p.name || "").trim() || null,
            gwl: p.gwl_nr || null,
            floz: source === "floz" ? Number(p.floz) || null : null,
            lines: lines.map(l => l.map(c => [c[0], c[1]])).filter(l => l.length > 1)
        };
    }

    function fetchBox(source, i, j) {
        const layer = SOURCES[source].layer;
        const key = `${layer}|${i}|${j}`;
        if (boxCache.has(key)) return boxCache.get(key);
        const env = [i * BOX, j * BOX, (i + 1) * BOX, (j + 1) * BOX].join(",");
        const base = `${API}/identify?geometry=${env}&geometryType=esriGeometryEnvelope&layers=all:${layer}` +
            `&tolerance=0&mapExtent=${env}&imageDisplay=1000,1000,96&sr=2056&returnGeometry=true&geometryFormat=geojson&lang=de&limit=${PAGE}`;
        const promise = (async () => {
            const out = new Map();
            for (let offset = 0; offset < 50000; offset += PAGE) {
                const data = await getJson(`${base}&offset=${offset}`);
                const results = data.results || [];
                for (const f of results) { const n = normalise(f, source); if (n.lines.length) out.set(n.id, n); }
                if (results.length < PAGE) break;
            }
            return [...out.values()];
        })().catch(error => { boxCache.delete(key); throw error; });
        boxCache.set(key, promise);
        return promise;
    }

    /* all features touching a bbox, merged by id */
    async function fetchArea(source, b, progress) {
        const boxes = [];
        for (let j = Math.floor(b.minN / BOX); j <= Math.floor((b.maxN - 1e-6) / BOX); j++)
            for (let i = Math.floor(b.minE / BOX); i <= Math.floor((b.maxE - 1e-6) / BOX); i++) boxes.push([i, j]);
        const merged = new Map();
        let next = 0, done = 0;
        const worker = async () => {
            while (next < boxes.length) {
                const [i, j] = boxes[next++];
                for (const f of await fetchBox(source, i, j)) merged.set(f.id, f);
                progress?.(++done, boxes.length);
            }
        };
        await Promise.all(Array.from({ length: Math.min(6, boxes.length) }, worker));
        return [...merged.values()];
    }

    /*
     * All parts of a river: first the names that contain the text, then the
     * full geometry for each name of which one "|"-part equals it exactly
     * ("Linth | Linthkanal" belongs to the Linth).
     */
    async function findRiver(name) {
        const layer = SOURCES.tlm.layer;
        const wanted = name.trim().toLowerCase();
        const list = await getJson(`${API}/find?layer=${layer}&searchText=${encodeURIComponent(name)}&searchField=name&contains=true&returnGeometry=false&sr=2056&lang=de`);
        const names = [...new Set((list.results || []).map(f => ((f.properties || f.attributes || {}).name || "").trim()).filter(Boolean))];
        const matching = names.filter(n => n.toLowerCase().split("|").map(t => t.trim()).includes(wanted));
        const features = new Map();
        for (const full of matching) {
            const data = await getJson(`${API}/find?layer=${layer}&searchText=${encodeURIComponent(full)}&searchField=name&contains=false` +
                `&returnGeometry=true&geometryFormat=geojson&sr=2056&lang=de`);
            for (const f of data.results || []) { const n = normalise(f, "tlm"); if (n.lines.length) features.set(n.id, n); }
        }
        return { features: [...features.values()], names };
    }

    function typeName(code) {
        return typeNames[code] || `Typ ${code}`;
    }

    /* ============================================================
       NETWORK: stream order, upstream tracing
       ============================================================ */

    const nodeKey = p => `${Math.round(p[0] * 2)},${Math.round(p[1] * 2)}`;      // 0.5 m

    /* one edge per line part of the network types */
    function edgesOf(features) {
        const edges = [];
        for (const f of features) {
            if (!NETWORK.has(f.type)) continue;
            f.lines.forEach((l, part) => edges.push({ f, part, a: nodeKey(l[0]), b: nodeKey(l[l.length - 1]) }));
        }
        return edges;
    }

    /*
     * Strahler order on the directed network (lines run downstream): an edge
     * without inflow has order 1; otherwise the highest inflowing order, +1
     * if two or more different streams share it. Cycles (rare digitising
     * errors) are cut.
     */
    function strahler(features) {
        const edges = edgesOf(features);
        const into = new Map();                                   // node -> edges ending there
        for (const e of edges) { if (!into.has(e.b)) into.set(e.b, []); into.get(e.b).push(e); }
        const order = new Map(), lineage = new Map();
        const visiting = new Set();
        const solve = root => {
            const stack = [[root, false]];
            while (stack.length) {
                const [e, ready] = stack.pop();
                if (order.has(e)) continue;
                const ins = (into.get(e.a) || []).filter(x => x !== e);
                if (!ready) {
                    visiting.add(e);
                    stack.push([e, true]);
                    for (const x of ins) if (!order.has(x) && !visiting.has(x)) stack.push([x, false]);
                    continue;
                }
                // the order only rises where two different streams of the
                // highest order meet; a side arm that splits off and joins
                // again carries the same lineage and does not count twice
                let max = 0;
                for (const x of ins) max = Math.max(max, order.get(x) || 0);
                if (max === 0) { order.set(e, 1); lineage.set(e, e); }
                else {
                    const lines = new Set(ins.filter(x => order.get(x) === max).map(x => lineage.get(x)));
                    if (lines.size > 1) { order.set(e, max + 1); lineage.set(e, e); }
                    else { order.set(e, max); lineage.set(e, [...lines][0]); }
                }
                visiting.delete(e);
            }
        };
        for (const e of edges) solve(e);
        for (const e of edges) {
            if (!e.f.order) e.f.order = [];
            e.f.order[e.part] = order.get(e);
        }
    }

    /* the river's lines plus everything that flows into them, recursively */
    function traceUpstream(features, main) {
        const mainIds = new Set(main.map(f => f.id));
        const edges = edgesOf(features);
        const into = new Map();
        for (const e of edges) { if (!into.has(e.b)) into.set(e.b, []); into.get(e.b).push(e); }
        const keep = new Set(mainIds);
        const queue = [];
        for (const f of features) if (mainIds.has(f.id)) for (const l of f.lines) for (const p of l) queue.push(nodeKey(p));
        const seen = new Set(queue);
        while (queue.length) {
            const n = queue.pop();
            for (const e of into.get(n) || []) {
                keep.add(e.f.id);
                if (!seen.has(e.a)) { seen.add(e.a); queue.push(e.a); }
            }
        }
        return features.filter(f => keep.has(f.id));
    }

    /* ============================================================
       CLIPPING (bbox, then polygon)
       ============================================================ */

    function clipSegBox(a, b, box) {
        let t0 = 0, t1 = 1;
        const dx = b[0] - a[0], dy = b[1] - a[1];
        const p = [-dx, dx, -dy, dy], q = [a[0] - box.minE, box.maxE - a[0], a[1] - box.minN, box.maxN - a[1]];
        for (let k = 0; k < 4; k++) {
            if (p[k] === 0) { if (q[k] < 0) return null; continue; }
            const t = q[k] / p[k];
            if (p[k] < 0) { if (t > t1) return null; if (t > t0) t0 = t; }
            else { if (t < t0) return null; if (t < t1) t1 = t; }
        }
        return [[a[0] + t0 * dx, a[1] + t0 * dy], [a[0] + t1 * dx, a[1] + t1 * dy]];
    }

    function inRing(ring, e, n) {
        let inside = false;
        for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
            const [xi, yi] = ring[i], [xj, yj] = ring[j];
            if ((yi > n) !== (yj > n) && e < (xj - xi) * (n - yi) / (yj - yi) + xi) inside = !inside;
        }
        return inside;
    }

    function clipSegRing(a, b, ring) {
        const ts = [0, 1];
        const dx = b[0] - a[0], dy = b[1] - a[1];
        for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
            const [x1, y1] = ring[j], [x2, y2] = ring[i];
            const ex = x2 - x1, ey = y2 - y1, den = dx * ey - dy * ex;
            if (Math.abs(den) < 1e-12) continue;
            const t = ((x1 - a[0]) * ey - (y1 - a[1]) * ex) / den;
            const u = ((x1 - a[0]) * dy - (y1 - a[1]) * dx) / den;
            if (t > 0 && t < 1 && u >= 0 && u <= 1) ts.push(t);
        }
        ts.sort((x, y) => x - y);
        const out = [];
        for (let k = 0; k + 1 < ts.length; k++) {
            const tm = (ts[k] + ts[k + 1]) / 2;
            if (ts[k + 1] - ts[k] < 1e-9 || !inRing(ring, a[0] + tm * dx, a[1] + tm * dy)) continue;
            out.push([[a[0] + ts[k] * dx, a[1] + ts[k] * dy], [a[0] + ts[k + 1] * dx, a[1] + ts[k + 1] * dy]]);
        }
        return out;
    }

    function clipLine(pts, box, ring) {
        const pieces = [];
        let cur = null;
        const push = (p, q) => {
            const same = cur && Math.abs(cur[cur.length - 1][0] - p[0]) < 1e-6 && Math.abs(cur[cur.length - 1][1] - p[1]) < 1e-6;
            if (same) cur.push(q); else { cur = [p, q]; pieces.push(cur); }
        };
        for (let k = 0; k + 1 < pts.length; k++) {
            const s = clipSegBox(pts[k], pts[k + 1], box);
            if (!s) { cur = null; continue; }
            if (!ring) { push(s[0], s[1]); continue; }
            const parts = clipSegRing(s[0], s[1], ring);
            if (!parts.length) { cur = null; continue; }
            for (const [p, q] of parts) push(p, q);
        }
        return pieces.filter(l => l.length > 1);
    }

    function clipFeatures(features, box, ring) {
        const out = [];
        for (const f of features) {
            const lines = [], order = [];
            f.lines.forEach((l, part) => {
                for (const piece of clipLine(l, box, ring)) { lines.push(piece); order.push(f.order?.[part]); }
            });
            if (lines.length) out.push({ ...f, lines, order });
        }
        return out;
    }

    /* ============================================================
       HEIGHTS (profile service, swissALTI3D 2 m)
       ============================================================ */

    const ptKey = p => `${Math.round(p[0] * 100)},${Math.round(p[1] * 100)}`;

    async function heights(features, progress) {
        const unique = new Map();
        for (const f of features) for (const l of f.lines) for (const p of l) { const k = ptKey(p); if (!unique.has(k)) unique.set(k, p); }
        if (unique.size > MAX_HEIGHT_POINTS) throw new Error(`${unique.size.toLocaleString("de-CH")} vertices – too many for heights. Choose a smaller area or flat export.`);
        const pts = [...unique.values()];
        const chunks = [];
        for (let k = 0; k < pts.length; k += 4900) chunks.push(pts.slice(k, k + 4900));
        const alt = new Map();
        let next = 0, done = 0;
        const worker = async () => {
            while (next < chunks.length) {
                const chunk = chunks[next++];
                for (let attempt = 0; ; attempt++) {
                    try {
                        const r = await fetch(`${PROFILE}?sr=2056&distinct_points=true&offset=0&nb_points=${chunk.length}`, {
                            method: "POST", headers: { "Content-Type": "application/json" },
                            body: JSON.stringify({ type: "LineString", coordinates: chunk.map(p => [Math.round(p[0] * 100) / 100, Math.round(p[1] * 100) / 100]) })
                        });
                        if (!r.ok) throw new Error(`HTTP ${r.status}`);
                        for (const q of await r.json()) {
                            const z = q.alts?.DTM2 ?? q.alts?.COMB;
                            if (z !== undefined && z !== null) alt.set(ptKey([q.easting, q.northing]), z);
                        }
                        break;
                    } catch (error) {
                        if (attempt >= 2) throw error;
                        await new Promise(res => setTimeout(res, 500 * (attempt + 1)));
                    }
                }
                progress?.(++done, chunks.length);
            }
        };
        await Promise.all(Array.from({ length: Math.min(4, chunks.length) }, worker));

        let missing = 0;
        for (const f of features) {
            f.z = f.lines.map(l => {
                const z = l.map(p => { const v = alt.get(ptKey(p)); return v === undefined ? NaN : v; });
                // fill gaps along the line from the neighbours
                let last = NaN;
                for (let k = 0; k < z.length; k++) { if (z[k] === z[k]) last = z[k]; else if (last === last) { z[k] = last; missing++; } }
                last = NaN;
                for (let k = z.length - 1; k >= 0; k--) { if (z[k] === z[k]) last = z[k]; else { z[k] = last === last ? last : 0; missing++; } }
                return z;
            });
        }
        return missing;
    }

    /* ============================================================
       RUN
       ============================================================ */

    function extent() {
        const which = el("riv-area")?.value || "tile";
        if (which === "area") {
            const b = window.swissArea?.bbox?.();
            if (!b) throw new Error("No area drawn: use “Draw area” in Map and search (left).");
            return { ...b, label: "drawn area", ring: window.swissArea.polygon() };
        }
        if (which === "print") {
            const a = window.swissPrint?.area;
            if (!a || !(a.cE === a.cE)) throw new Error("No print area set (7 3D Print).");
            return { minE: a.cE - a.w / 2, maxE: a.cE + a.w / 2, minN: a.cN - a.h / 2, maxN: a.cN + a.h / 2, label: "print area" };
        }
        if (which === "view") {
            if (typeof map === "undefined" || !map) throw new Error("The map is not ready.");
            const bb = map.getBounds();
            const c = [bb.getSouthWest(), bb.getNorthWest(), bb.getNorthEast(), bb.getSouthEast()].map(p => proj4("EPSG:4326", "EPSG:2056", [p.lng, p.lat]));
            return { minE: Math.min(...c.map(p => p[0])), maxE: Math.max(...c.map(p => p[0])), minN: Math.min(...c.map(p => p[1])), maxN: Math.max(...c.map(p => p[1])), label: "map view" };
        }
        if (typeof currentTile === "undefined" || !currentTile || typeof swissTileExtentLV95 !== "function") throw new Error("Select a tile first (or choose another area).");
        return { ...swissTileExtentLV95(0), label: "tile" };
    }

    const km2 = b => (b.maxE - b.minE) * (b.maxN - b.minN) / 1e6;

    function settings() {
        const types = new Set();
        if (el("riv-t-rivers")?.checked !== false) types.add(4);
        if (el("riv-t-lakes")?.checked !== false) { types.add(101); types.add(100); }
        if (el("riv-t-axes")?.checked) types.add(6);
        if (el("riv-t-dry")?.checked) types.add(7);
        if (el("riv-t-tunnels")?.checked) types.add(3);
        return {
            mode: el("riv-mode")?.value || "area",
            source: el("riv-source")?.value || "tlm",
            name: (el("riv-name")?.value || "").trim(),
            upstream: el("riv-upstream")?.checked !== false,
            types
        };
    }

    async function load() {
        if (state.busy) return state.result;
        state.busy = true;
        updateButtons();
        const t0 = performance.now();
        try {
            const o = settings();
            const progress = (what) => (d, n) => { const t = `${what} ${d}/${n}…`; status(t); info(t); };
            let features, label, box = null, ring = null;

            if (o.mode === "name") {
                if (!o.name) throw new Error("Enter the name of a river or stream.");
                status(`Searching “${o.name}”…`);
                info(`Searching “${o.name}”…`);
                const found = await findRiver(o.name);
                if (!found.features.length) {
                    throw new Error(found.names.length
                        ? `No water body called “${o.name}”. Similar names: ${found.names.slice(0, 8).join(", ")}.`
                        : `No water body called “${o.name}” in swissTLM3D.`);
                }
                const { main, traced, all } = await walkRiver(o, found.features, progress);
                strahler(all.length ? all : main);              // order from everything loaded around the river
                if (!o.upstream) {
                    features = main;
                    label = `${o.name}`;
                } else {
                    features = traced;
                    // lake outlines the network flows through
                    if (o.types.has(101)) features.push(...lakesOn(features, all));
                    label = `${o.name} with tributaries`;
                }
            } else {
                const b = extent();
                if (km2(b) > MAX_AREA_KM2) throw new Error(`${km2(b).toFixed(0)} km² – at most ${MAX_AREA_KM2} km² (30 × 30 km). Zoom the map in or draw a smaller area.`);
                const all = await fetchArea(o.source, b, progress("Loading the water network: box"));
                if (o.source === "tlm") strahler(all);
                else for (const f of all) f.order = f.lines.map(() => f.floz);
                box = b;
                ring = b.ring || null;
                features = clipFeatures(all, b, ring);
                label = b.label;
            }

            features = features.filter(f => o.source === "floz" && o.mode === "area" ? true : o.types.has(f.type));
            for (const f of features) { if (!f.order) f.order = f.lines.map(() => null); f.typeName = typeName(f.type); }
            if (!features.length) throw new Error("No water network found here with the chosen types.");

            const parts = features.reduce((s, f) => s + f.lines.length, 0);
            const length = features.reduce((s, f) => s + f.lines.reduce((t, l) => t + lineLength(l), 0), 0);
            const maxOrder = Math.max(0, ...features.flatMap(f => f.order.filter(Boolean)));
            const source = o.mode === "name" ? "tlm" : o.source;
            state.result = { features, label, box: box || bboxOf(features), ring, source, opts: o, heights: false, maxOrder };
            info(`${parts.toLocaleString("de-CH")} lines, ${(length / 1000).toFixed(1)} km` +
                (maxOrder ? `, stream order up to ${maxOrder}` : "") + ` – ${label}. ${SOURCES[source].label}. ${((performance.now() - t0) / 1000).toFixed(1)} s.` +
                (source === "tlm" && o.mode === "area" ? " Stream order counted inside the loaded area only." : ""));
            status("River network ready.");
            drawMap();
            await draw3d();
            return state.result;
        } catch (error) {
            console.error("[rivers]", error);
            info(error.message);
            status(`River network failed: ${error.message}`);
            return null;
        } finally {
            state.busy = false;
            updateButtons();
        }
    }

    /*
     * Follows a river box by box (2.5 km): the name search returns at most
     * about 200 parts, so the river itself is continued from the boxes, and
     * with tributaries the boxes grow wherever a traced stream starts close
     * to the edge of the boxes loaded so far. Only the catchment is loaded,
     * not the whole bounding box.
     */
    async function walkRiver(o, seed, progress) {
        const wanted = o.name.trim().toLowerCase();
        const isMain = f => (f.name || "").toLowerCase().split("|").map(t => t.trim()).includes(wanted);
        const main = new Map(seed.map(f => [f.id, f]));
        const boxes = new Set(), fetched = new Set(), all = new Map();
        const key = (i, j) => `${i},${j}`;
        const MAX_BOXES = Math.round(MAX_TRACE_KM2 / (BOX * BOX / 1e6));
        const around = (e, n, out) => {
            const i = Math.floor(e / BOX), j = Math.floor(n / BOX);
            for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) out.add(key(i + di, j + dj));
        };
        const nearSides = (e, n, out, tol = 150) => {
            const i = Math.floor(e / BOX), j = Math.floor(n / BOX);
            const fx = e - i * BOX, fy = n - j * BOX;
            out.add(key(i, j));
            if (fx < tol) out.add(key(i - 1, j));
            if (BOX - fx < tol) out.add(key(i + 1, j));
            if (fy < tol) out.add(key(i, j - 1));
            if (BOX - fy < tol) out.add(key(i, j + 1));
        };
        let traced = [];
        for (let round = 0; round < 60; round++) {
            const want = new Set();
            for (const f of main.values()) for (const l of f.lines) for (let k = 0; k < l.length; k += 4) around(l[k][0], l[k][1], want);
            if (o.upstream) {
                const ends = new Set();
                for (const f of traced) if (NETWORK.has(f.type)) for (const l of f.lines) ends.add(nodeKey(l[l.length - 1]));
                for (const f of traced) if (NETWORK.has(f.type)) for (const l of f.lines) if (!ends.has(nodeKey(l[0]))) nearSides(l[0][0], l[0][1], want);
            }
            const todo = [...want].filter(k => !fetched.has(k));
            if (!todo.length) break;
            if (fetched.size + todo.length > MAX_BOXES) {
                throw new Error(`The ${o.upstream ? "catchment" : "river"} of “${o.name}” is larger than about ${MAX_TRACE_KM2} km². ` +
                    (o.upstream ? "Untick “with tributaries”, or choose Area and draw the part you need." : "Choose Area and draw the part you need."));
            }
            let next = 0, done = 0;
            const worker = async () => {
                while (next < todo.length) {
                    const k = todo[next++];
                    const [i, j] = k.split(",").map(Number);
                    for (const f of await fetchBox("tlm", i, j)) all.set(f.id, f);
                    fetched.add(k);
                    progress(`Following ${o.name}: ${fetched.size} boxes of 2.5 km, round ${round + 1}`)(++done, todo.length);
                }
            };
            await Promise.all(Array.from({ length: Math.min(6, todo.length) }, worker));
            for (const f of all.values()) if (isMain(f) && !main.has(f.id)) main.set(f.id, f);
            if (o.upstream) traced = traceUpstream([...all.values()], [...main.values()]);
        }
        // use the box copies (same ids) so the stream order lands on them
        for (const id of main.keys()) if (all.has(id)) main.set(id, all.get(id));
        if (o.upstream) traced = traceUpstream([...all.values()], [...main.values()]);
        return { main: [...main.values()], traced, all: [...all.values()] };
    }

    async function ensureHeights() {
        const r = state.result;
        if (!r || r.heights) return r;
        const before = el("riv-info")?.textContent || "";
        const missing = await heights(r.features, (d, n) => { status(`Heights from swissALTI3D ${d}/${n}…`); info(`Heights from swissALTI3D ${d}/${n}…`); });
        r.heights = true;
        info(before);
        if (missing) console.warn(`[rivers] ${missing} vertices without height, filled from neighbours`);
        return r;
    }

    function bboxOf(features) {
        let minE = Infinity, minN = Infinity, maxE = -Infinity, maxN = -Infinity;
        for (const f of features) for (const l of f.lines) for (const [e, n] of l) {
            if (e < minE) minE = e; if (e > maxE) maxE = e; if (n < minN) minN = n; if (n > maxN) maxN = n;
        }
        return { minE, minN, maxE, maxN };
    }

    /*
     * Lake outlines (several line pieces per lake) that the traced lake axes
     * run through: pieces whose box meets an axis box, completed by all
     * pieces with the same lake number.
     */
    function lakesOn(network, all) {
        const axes = network.filter(f => f.type === 6).map(f => bboxOf([f]));
        if (!axes.length) return [];
        const hit = new Set(), gwl = new Set();
        for (const f of all) {
            if (f.type !== 101 && f.type !== 100) continue;
            const b = bboxOf([f]);
            if (axes.some(a => b.minE <= a.maxE + 50 && b.maxE >= a.minE - 50 && b.minN <= a.maxN + 50 && b.maxN >= a.minN - 50)) {
                hit.add(f.id);
                if (f.gwl) gwl.add(f.gwl);
            }
        }
        return all.filter(f => (f.type === 101 || f.type === 100) && (hit.has(f.id) || (f.gwl && gwl.has(f.gwl))));
    }

    const lineLength = l => { let s = 0; for (let k = 1; k < l.length; k++) s += Math.hypot(l[k][0] - l[k - 1][0], l[k][1] - l[k - 1][1]); return s; };

    /* ============================================================
       DRAWING: small map and 3D view
       ============================================================ */

    const widthPx = (f, part) => {
        if (f.type === 101 || f.type === 100) return 1.2;
        const o = f.order?.[part];
        return o ? Math.min(6, 0.9 + 0.7 * (o - 1)) : 1.4;
    };

    function drawMap() {
        if (state.map) { state.map.remove(); state.map = null; }
        const r = state.result;
        if (!r || typeof L === "undefined" || typeof map === "undefined" || !map || el("riv-map")?.checked === false) return;
        const group = L.layerGroup();
        for (const f of r.features) {
            f.lines.forEach((l, part) => {
                const ll = l.map(([e, n]) => { const [lon, lat] = proj4("EPSG:2056", "EPSG:4326", [e, n]); return [lat, lon]; });
                const dashed = f.type === 7 || f.type === 3;
                L.polyline(ll, { color: f.type === 101 || f.type === 100 ? "#1f6fd0" : "#2a8cff", weight: widthPx(f, part), opacity: 0.9, dashArray: dashed ? "4 4" : null, interactive: !!f.name })
                    .bindTooltip(f.name ? `${f.name}${f.order?.[part] ? ` · order ${f.order[part]}` : ""}` : "", { sticky: true })
                    .addTo(group);
            });
        }
        group.addTo(map);
        state.map = group;
    }

    const VERT = `
        attribute float aSide;
        attribute vec2 aDir;
        uniform float uBias;
        uniform float uPxPerUnit;
        uniform float uPxConst;
        uniform float uWidthPx;
        void main() {
            vec4 mc = modelViewMatrix * vec4(position, 1.0);
            float dc = length(mc.xyz);
            vec3 up = normalize((viewMatrix * vec4(0.0, 0.0, 1.0, 0.0)).xyz);
            float sinElev = max(abs(dot(normalize(-mc.xyz), up)), 0.12);
            float px = uPxConst + uPxPerUnit * dc;
            float halfW = 0.5 * uWidthPx * px / max(sqrt(sinElev), 0.6);
            vec3 p = position + vec3(-aDir.y, aDir.x, 0.0) * aSide * halfW;
            vec4 mv = modelViewMatrix * vec4(p, 1.0);
            float d = length(mv.xyz);
            float b = min(0.6 * d, uBias + px * 10.0 / sinElev);
            mv.xyz *= (d - b) / max(d, 1e-6);
            gl_Position = projectionMatrix * mv;
        }`;
    const FRAG = `
        uniform vec3 uColor;
        uniform float uOpacity;
        void main() { gl_FragColor = vec4(uColor, uOpacity); }`;

    function material(colour, w, onTop) {
        return new THREE.ShaderMaterial({
            uniforms: {
                uColor: { value: new THREE.Color(colour) }, uOpacity: { value: 0.95 }, uWidthPx: { value: w },
                uBias: { value: 0.3 }, uPxPerUnit: { value: 0 }, uPxConst: { value: 0 }
            },
            vertexShader: VERT, fragmentShader: FRAG,
            transparent: true, depthWrite: false, depthTest: !onTop, side: THREE.DoubleSide
        });
    }

    function updateBias(renderer, scene, camera) {
        const u = this.material?.uniforms;
        if (!u) return;
        const h = renderer?.domElement?.clientHeight || renderer?.domElement?.height || 800;
        if (camera.isOrthographicCamera) { u.uPxPerUnit.value = 0; u.uPxConst.value = (camera.top - camera.bottom) / (camera.zoom || 1) / h; }
        else { u.uPxPerUnit.value = 2 * Math.tan((camera.fov || 50) * Math.PI / 360) / (camera.zoom || 1) / h; u.uPxConst.value = 0; }
    }

    function worldOffset() {
        try {
            const box = currentPointCloud?.boundingBox?.clone();
            const ext = currentTile && typeof swissTileExtentLV95 === "function" ? swissTileExtentLV95(0) : null;
            if (!box || !ext) return [0, 0];
            if (currentPointCloud.matrixWorld && !currentPointCloud.isLaz) box.applyMatrix4(currentPointCloud.matrixWorld);
            const dx = box.min.x - ext.minE, dy = box.min.y - ext.minN;
            if (Math.abs(dx) > 100000 || Math.abs(dy) > 100000) return [dx, dy];
        } catch (error) { /* LV95 */ }
        return [0, 0];
    }

    function ribbon(items, origin) {
        let nv = 0, ni = 0;
        for (const it of items) { nv += it.pts.length * 2; ni += (it.pts.length - 1) * 6; }
        const pos = new Float32Array(nv * 3), side = new Float32Array(nv), dir = new Float32Array(nv * 2), idx = new Uint32Array(ni);
        let v = 0, t = 0;
        for (const { pts, z } of items) {
            const n = pts.length;
            for (let k = 0; k < n; k++) {
                const a = pts[Math.max(0, k - 1)], b = pts[Math.min(n - 1, k + 1)];
                const tx = b[0] - a[0], ty = b[1] - a[1], L = Math.hypot(tx, ty) || 1;
                for (let q = 0; q < 2; q++) {
                    const m = v + 2 * k + q;
                    pos[m * 3] = pts[k][0] - origin[0]; pos[m * 3 + 1] = pts[k][1] - origin[1]; pos[m * 3 + 2] = z[k] + 0.3;
                    side[m] = q ? -1 : 1; dir[m * 2] = tx / L; dir[m * 2 + 1] = ty / L;
                }
                if (k + 1 < n) { const q = v + 2 * k; idx[t++] = q; idx[t++] = q + 1; idx[t++] = q + 3; idx[t++] = q; idx[t++] = q + 3; idx[t++] = q + 2; }
            }
            v += 2 * n;
        }
        const geo = new THREE.BufferGeometry();
        const set = (name, attr) => (geo.setAttribute ? geo.setAttribute(name, attr) : geo.addAttribute(name, attr));
        set("position", new THREE.BufferAttribute(pos, 3));
        set("aSide", new THREE.BufferAttribute(side, 1));
        set("aDir", new THREE.BufferAttribute(dir, 2));
        geo.setIndex(new THREE.BufferAttribute(idx, 1));
        geo.computeBoundingSphere();
        return geo;
    }

    function clear3d() {
        if (!state.group) return;
        state.group.parent?.remove(state.group);
        state.group.traverse(o => { o.geometry?.dispose?.(); o.material?.dispose?.(); });
        state.group = null;
        window.ATMO?.invalidate?.();
    }

    async function draw3d() {
        clear3d();
        const r = state.result;
        if (!r || !el("riv-show")?.checked || typeof viewer === "undefined" || !viewer?.scene || typeof THREE === "undefined") return;
        await ensureHeights();
        if (state.result !== r) return;
        if (!state.scene) {
            state.scene = new THREE.Scene();
            if (window.swissOverlayScene) window.swissOverlayScene(state.scene, 16);
            else viewer.scene.scene.add(state.scene);
        }
        const [dx, dy] = worldOffset();
        const origin = [Math.round(r.box.minE), Math.round(r.box.minN)];
        const colour = el("riv-colour")?.value || "#3aa0ff";
        const onTop = (el("riv-depth")?.value || "top") === "top";
        const byWidth = new Map();
        for (const f of r.features) f.lines.forEach((l, part) => {
            const w = Math.round(widthPx(f, part) * 10) / 10;
            if (!byWidth.has(w)) byWidth.set(w, []);
            byWidth.get(w).push({ pts: l, z: f.z[part] });
        });
        const group = new THREE.Group();
        group.name = "swiss-rivers";
        group.position.set(origin[0] + dx, origin[1] + dy, 0);
        for (const [w, items] of byWidth) {
            const m = new THREE.Mesh(ribbon(items, origin), material(colour, w, onTop));
            m.renderOrder = 32; m.frustumCulled = false; m.onBeforeRender = updateBias;
            group.add(m);
        }
        state.scene.add(group);
        state.group = group;
        window.ATMO?.invalidate?.();
        status("River network shown in 3D.");
    }

    async function zoomTo() {
        const r = state.result;
        if (!r) return;
        if (typeof map !== "undefined" && map) {
            const b = r.box, sw = proj4("EPSG:2056", "EPSG:4326", [b.minE, b.minN]), ne = proj4("EPSG:2056", "EPSG:4326", [b.maxE, b.maxN]);
            try { map.fitBounds([[sw[1], sw[0]], [ne[1], ne[0]]], { padding: [10, 10] }); } catch (error) { /* map hidden */ }
        }
        if (typeof viewer === "undefined" || !viewer?.scene?.view) return;
        await ensureHeights();
        const [dx, dy] = worldOffset(), b = r.box;
        let zMin = Infinity, zMax = -Infinity;
        for (const f of r.features) for (const z of f.z || []) for (const v of z) { if (v < zMin) zMin = v; if (v > zMax) zMax = v; }
        if (!(zMax >= zMin)) { zMin = 500; zMax = 500; }
        const cx = (b.minE + b.maxE) / 2 + dx, cy = (b.minN + b.maxN) / 2 + dy, size = Math.max(b.maxE - b.minE, b.maxN - b.minN);
        const target = new THREE.Vector3(cx, cy, (zMin + zMax) / 2);
        const pos = new THREE.Vector3(cx + 0.45 * size, cy - 0.75 * size, zMax + 0.7 * size);
        if (typeof viewer.scene.view.setView === "function") viewer.scene.view.setView(pos, target, 700);
        else { viewer.scene.view.position.copy(pos); viewer.scene.view.lookAt(target); }
    }

    /* ============================================================
       EXPORT
       ============================================================ */

    function layerOf(f, part) {
        if (DXF_TYPE[f.type]) return DXF_TYPE[f.type];
        const o = f.order?.[part];
        return o ? `GEWAESSER_ORDNUNG_${o}` : "GEWAESSER";
    }

    const LAYER_COLOR = name => {
        if (name === "SEE" || name === "INSEL") return { aci: 5, rgb: [31, 111, 208] };
        if (name === "SEEACHSE") return { aci: 4, rgb: [120, 180, 230] };
        if (name === "TROCKENRINNE") return { aci: 8, rgb: [140, 160, 180] };
        if (name === "DRUCKSTOLLEN") return { aci: 9, rgb: [170, 170, 170] };
        return { aci: 5, rgb: [42, 140, 255] };
    };

    /* print width in mm: grows with stream order */
    function plotWidth(name) {
        const m = /ORDNUNG_(\d+)/.exec(name);
        const base = Number(el("riv-width")?.value || 0.18);
        if (m) return Math.round((base * (1 + 0.45 * (Number(m[1]) - 1))) * 100) / 100;
        if (name === "SEE" || name === "INSEL") return base;
        return Math.round(base * 0.7 * 100) / 100;
    }

    function names() {
        const r = state.result;
        const absolute = !!el("topo-abs")?.checked;
        const b = r.box;
        const origin = absolute ? [0, 0] : [Math.round(((b.minE + b.maxE) / 2) / 100) * 100, Math.round(((b.minN + b.maxN) / 2) / 100) * 100];
        const what = (r.opts.mode === "name" ? r.opts.name.replace(/[^A-Za-z0-9äöüÄÖÜéèàç_-]+/g, "_") + (r.opts.upstream ? "_system" : "") : `${Math.round(b.minE)}_${Math.round(b.minN)}`);
        const base = `rivers_${what}_${r.source}`;
        return { origin, absolute, base: `${base}_LV95${absolute ? "" : `_origin_${origin[0]}_${origin[1]}`}` };
    }

    function usedLayers(r) {
        const set = new Set();
        for (const f of r.features) f.lines.forEach((l, part) => set.add(layerOf(f, part)));
        return [...set].sort((a, b) => {
            const oa = /ORDNUNG_(\d+)/.exec(a), ob = /ORDNUNG_(\d+)/.exec(b);
            if (oa && ob) return Number(ob[1]) - Number(oa[1]);
            return oa ? -1 : ob ? 1 : a.localeCompare(b);
        });
    }

    const isClosed = l => l.length > 3 && Math.abs(l[0][0] - l[l.length - 1][0]) < 0.01 && Math.abs(l[0][1] - l[l.length - 1][1]) < 0.01;

    async function exportDxf() {
        const r = state.result || await load();
        if (!r) return;
        const flat = (el("riv-dxf-z")?.value || "3d") === "flat";
        if (!flat) await ensureHeights();
        const { origin, base } = names();
        const layers = usedLayers(r);
        const f3 = v => v.toFixed(3), out = [];
        const g = (c, v) => out.push(String(c), String(v));
        g(0, "SECTION"); g(2, "HEADER"); g(9, "$ACADVER"); g(1, "AC1009"); g(9, "$INSUNITS"); g(70, 6); g(0, "ENDSEC");
        g(0, "SECTION"); g(2, "TABLES"); g(0, "TABLE"); g(2, "LAYER"); g(70, layers.length);
        for (const name of layers) { g(0, "LAYER"); g(2, name); g(70, 0); g(62, LAYER_COLOR(name).aci); g(6, "CONTINUOUS"); }
        g(0, "ENDTAB"); g(0, "ENDSEC");
        g(0, "SECTION"); g(2, "ENTITIES");
        let count = 0;
        for (const f of r.features) f.lines.forEach((l, part) => {
            const layer = layerOf(f, part), closed = isClosed(l), pts = closed ? l.slice(0, -1) : l;
            g(0, "POLYLINE"); g(8, layer); g(66, 1); g(10, 0); g(20, 0); g(30, 0); g(70, (closed ? 1 : 0) + 8);
            pts.forEach(([e, n], k) => { g(0, "VERTEX"); g(8, layer); g(10, f3(e - origin[0])); g(20, f3(n - origin[1])); g(30, f3(flat ? 0 : f.z[part][k])); g(70, 32); });
            g(0, "SEQEND"); g(8, layer);
            count++;
        });
        g(0, "ENDSEC"); g(0, "EOF");
        window.swissExport.download(`${base}${flat ? "_flat" : "_3D"}.dxf`, out.join("\r\n") + "\r\n", "application/dxf");
        window.usageCounter?.hit?.("downloads");
        status(`River network exported (DXF, ${count} polylines${flat ? ", flat" : " on the terrain"}).`);
    }

    async function exportRhino() {
        const r = state.result || await load();
        if (!r) return;
        await ensureHeights();
        const { origin, base } = names();
        const layers = usedLayers(r);
        const index = new Map(layers.map((n, k) => [n, k]));
        const curves = [];
        for (const f of r.features) f.lines.forEach((l, part) => {
            const closed = isClosed(l), pts = closed ? l.slice(0, -1) : l;
            const arr = new Float64Array(pts.length * 3);
            pts.forEach(([e, n], k) => { arr[k * 3] = e - origin[0]; arr[k * 3 + 1] = n - origin[1]; arr[k * 3 + 2] = f.z[part][k]; });
            curves.push({ name: [f.name, f.typeName, f.order?.[part] ? `order ${f.order[part]}` : ""].filter(Boolean).join(" · "), layer: index.get(layerOf(f, part)), points: arr, closed });
        });
        const bytes = await window.swissExport.rhino3dm({
            strings: {
                origin_LV95_E: origin[0], origin_LV95_N: origin[1],
                coordinates: origin[0] ? `Local: LV95 = x + ${origin[0]}, y + ${origin[1]}; heights LN02 (absolute)` : "Absolute LV95, heights LN02",
                source: SOURCES[r.source].label + "; heights swissALTI3D © swisstopo",
                extent: r.label
            },
            layers: layers.map(n => ({ name: n, color: LAYER_COLOR(n).rgb, plotWeight: plotWidth(n) })),
            meshes: [], curves
        }, status);
        window.swissExport.download(`${base}.3dm`, bytes, "application/octet-stream");
        window.usageCounter?.hit?.("downloads");
        status(`River network exported (Rhino, ${curves.length} polylines on ${layers.length} layers).`);
    }

    async function exportSvg() {
        const r = state.result || await load();
        if (!r) return;
        const b = r.box;
        const scale = Number(el("riv-scale")?.value || 25000);
        const mm = 1000 / scale;
        const W = (b.maxE - b.minE) * mm, H = (b.maxN - b.minN) * mm;
        if (W > 5000 || H > 5000) throw new Error(`The plan would be ${W.toFixed(0)} × ${H.toFixed(0)} mm – choose a smaller scale.`);
        const X = e => ((e - b.minE) * mm).toFixed(2), Y = n => ((b.maxN - n) * mm).toFixed(2);
        const groups = usedLayers(r).map(name => {
            const paths = [];
            for (const f of r.features) f.lines.forEach((l, part) => {
                if (layerOf(f, part) !== name) return;
                const d = "M" + l.map(([e, n]) => `${X(e)} ${Y(n)}`).join("L") + (isClosed(l) ? "Z" : "");
                paths.push(`    <path${f.name ? ` data-name="${f.name.replace(/"/g, "&quot;")}"` : ""} d="${d}"/>`);
            });
            const dash = name === "TROCKENRINNE" || name === "DRUCKSTOLLEN" ? ` stroke-dasharray="${(plotWidth(name) * 4).toFixed(2)} ${(plotWidth(name) * 3).toFixed(2)}"` : "";
            return `  <g id="${name}" fill="none" stroke="#1f6fd0" stroke-width="${plotWidth(name)}"${dash} stroke-linejoin="round" stroke-linecap="round">\n${paths.join("\n")}\n  </g>`;
        });
        const svg = [
            `<?xml version="1.0" encoding="UTF-8"?>`,
            `<!-- River network, ${SOURCES[r.source].label}. Scale 1:${scale}. LV95 extent E ${Math.round(b.minE)}–${Math.round(b.maxE)}, N ${Math.round(b.minN)}–${Math.round(b.maxN)}. Units: mm on paper. -->`,
            `<svg xmlns="http://www.w3.org/2000/svg" width="${W.toFixed(2)}mm" height="${H.toFixed(2)}mm" viewBox="0 0 ${W.toFixed(2)} ${H.toFixed(2)}">`,
            ...groups,
            `</svg>`
        ].join("\n");
        window.swissExport.download(`${names().base.replace(/_origin_.*$/, "")}_1-${scale}.svg`, svg, "image/svg+xml");
        window.usageCounter?.hit?.("downloads");
        status(`River network exported (SVG 1:${scale}, ${W.toFixed(0)} × ${H.toFixed(0)} mm).`);
    }

    async function exportGeoJson() {
        const r = state.result || await load();
        if (!r) return;
        const withZ = (el("riv-dxf-z")?.value || "3d") !== "flat";
        if (withZ) await ensureHeights();
        const rd = v => Math.round(v * 100) / 100;
        const features = [];
        for (const f of r.features) f.lines.forEach((l, part) => features.push({
            type: "Feature",
            properties: { name: f.name, type: f.typeName, objektart: r.source === "tlm" ? f.type : null, gwl_nr: f.gwl, stream_order: f.order?.[part] ?? null, length_m: Math.round(lineLength(l)) },
            geometry: { type: "LineString", coordinates: l.map(([e, n], k) => withZ ? [rd(e), rd(n), rd(f.z[part][k])] : [rd(e), rd(n)]) }
        }));
        window.swissExport.download(`${names().base.replace(/_origin_.*$/, "")}.geojson`, JSON.stringify({
            type: "FeatureCollection", crs: { type: "name", properties: { name: "urn:ogc:def:crs:EPSG::2056" } }, features
        }), "application/geo+json");
        window.usageCounter?.hit?.("downloads");
        status(`River network exported (GeoJSON, ${features.length} lines).`);
    }

    /* ============================================================
       UI
       ============================================================ */

    function updateButtons() {
        if (el("riv-run")) el("riv-run").disabled = state.busy;
        for (const id of ["riv-3dm", "riv-dxf", "riv-svg", "riv-geojson"]) if (el(id)) el(id).disabled = state.busy;
        for (const id of ["riv-clear", "riv-zoom"]) if (el(id)) el(id).disabled = state.busy || !state.result;
    }

    function updateModeUI() {
        const name = (el("riv-mode")?.value || "area") === "name";
        if (el("riv-area-row")) el("riv-area-row").hidden = name;
        if (el("riv-name-row")) el("riv-name-row").hidden = !name;
        if (el("riv-source")) { el("riv-source").disabled = name; if (name) el("riv-source").value = "tlm"; }
        const tlm = (el("riv-source")?.value || "tlm") === "tlm";
        if (el("riv-types-row")) el("riv-types-row").hidden = !tlm;
    }

    function run(fn) {
        return () => fn().catch(error => { console.error("[rivers]", error); info(error.message); status(`Export failed: ${error.message}`); });
    }

    function clear() {
        clear3d();
        if (state.map) { state.map.remove(); state.map = null; }
        state.result = null;
        info("River network removed.");
        updateButtons();
    }

    function init() {
        if (!el("riv-run")) return;
        el("riv-run").addEventListener("click", () => { if (el("riv-show")) el("riv-show").checked = true; load(); });
        el("riv-name")?.addEventListener("keydown", e => { if (e.key === "Enter") el("riv-run").click(); });
        el("riv-clear")?.addEventListener("click", clear);
        el("riv-zoom")?.addEventListener("click", run(zoomTo));
        el("riv-3dm")?.addEventListener("click", run(exportRhino));
        el("riv-dxf")?.addEventListener("click", run(exportDxf));
        el("riv-svg")?.addEventListener("click", run(exportSvg));
        el("riv-geojson")?.addEventListener("click", run(exportGeoJson));
        el("riv-mode")?.addEventListener("change", updateModeUI);
        el("riv-source")?.addEventListener("change", updateModeUI);
        el("riv-map")?.addEventListener("change", drawMap);
        for (const id of ["riv-show", "riv-depth", "riv-colour"]) el(id)?.addEventListener("change", () => run(draw3d)());
        // the 3D layer follows the point cloud (its offset decides where it goes)
        setInterval(() => {
            const cloud = typeof currentPointCloud !== "undefined" ? currentPointCloud : null;
            if (cloud !== state.cloudSeen) { state.cloudSeen = cloud; if (state.result && state.group) run(draw3d)(); }
        }, 1500);
        updateModeUI();
        updateButtons();
    }

    if (typeof document !== "undefined" && document.addEventListener) {
        if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
        else init();
    }

    window.swissRivers = {
        load, state, zoomTo, exportDxf, exportRhino, exportSvg, exportGeoJson,
        _test: { strahler, traceUpstream, clipLine, clipFeatures, normalise, nodeKey }
    };
})();
