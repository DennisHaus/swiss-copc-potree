/*
 * Swiss LiDAR Viewer - own model (design intervention)
 *
 * Import a model of a planned intervention and use it instead of / on top of
 * swissALTI3D, e.g. to analyse surface water after a re-grading:
 *
 *   meshes   STL (binary or ASCII), OBJ          triangles, top surface used
 *   terrain  GeoTIFF (LV95), ESRI ASCII grid      heights per cell
 *
 * Coordinates: LV95 (E ~2.5 M, N ~1.2 M) are detected automatically, also
 * when the file is Y-up (OBJ "map Z to Y"). Local coordinates need an origin
 * E / N, read from file names like "…_origin_2600000_1200000…" (what this
 * tool's exports with a local origin produce) or typed in. Units m, cm, mm.
 *
 * Modes:
 *   replace  where the model lies, its top surface IS the ground (re-grading,
 *            excavation, new terrain incl. buildings)
 *   add      the model is put on top of the terrain (walls, buildings, dams)
 *
 * Used by hydro.js (window.swissDesign.apply) and shown in the 3D view.
 */

(function () {
    "use strict";

    const el = id => document.getElementById(id);
    const state = { model: null, group: null, scene: null, mapLayer: null };

    function info(text) { if (el("design-info")) el("design-info").textContent = text; }

    /* ============================================================
       PARSERS -> { tris: Float64Array (x,y,z × 3 per triangle) } or
                  { grid: { x0, yTop, res, w, h, z: Float32Array (row 0 = north) } }
       ============================================================ */

    function parseStl(buf) {
        const dv = new DataView(buf);
        if (buf.byteLength >= 84) {
            const n = dv.getUint32(80, true);
            if (84 + n * 50 === buf.byteLength) {
                const t = new Float64Array(n * 9);
                for (let i = 0; i < n; i++) for (let k = 0; k < 9; k++) t[i * 9 + k] = dv.getFloat32(84 + i * 50 + 12 + k * 4, true);
                return { tris: t };
            }
        }
        const text = new TextDecoder().decode(buf);
        const v = [];
        const re = /vertex\s+([-+\d.eE]+)\s+([-+\d.eE]+)\s+([-+\d.eE]+)/g;
        let m;
        while ((m = re.exec(text))) v.push(+m[1], +m[2], +m[3]);
        if (!v.length || v.length % 9) throw new Error("Not a readable STL file.");
        return { tris: Float64Array.from(v) };
    }

    function parseObj(text) {
        const V = [], T = [];
        for (const line of text.split(/\r?\n/)) {
            if (line.startsWith("v ")) {
                const p = line.trim().split(/\s+/);
                V.push(+p[1], +p[2], +p[3]);
            } else if (line.startsWith("f ")) {
                const idx = line.trim().split(/\s+/).slice(1).map(s => {
                    const i = parseInt(s, 10);
                    return i < 0 ? V.length / 3 + i : i - 1;
                });
                for (let k = 1; k + 1 < idx.length; k++) {
                    for (const i of [idx[0], idx[k], idx[k + 1]]) T.push(V[i * 3], V[i * 3 + 1], V[i * 3 + 2]);
                }
            }
        }
        if (!T.length) throw new Error("No faces in the OBJ file.");
        return { tris: Float64Array.from(T) };
    }

    function parseAsc(text) {
        const lines = text.split(/\r?\n/);
        const head = {};
        let k = 0;
        for (; k < lines.length; k++) {
            const m = lines[k].trim().match(/^([a-zA-Z_]+)\s+([-+\d.eE]+)$/);
            if (!m) break;
            head[m[1].toLowerCase()] = +m[2];
        }
        const w = head.ncols, h = head.nrows, res = head.cellsize;
        if (!w || !h || !res) throw new Error("Not an ESRI ASCII grid.");
        const nodata = head.nodata_value ?? -9999;
        const z = new Float32Array(w * h);
        const vals = lines.slice(k).join(" ").trim().split(/\s+/);
        for (let i = 0; i < w * h; i++) { const v = +vals[i]; z[i] = v === nodata || !(v === v) ? NaN : v; }
        const x0 = head.xllcorner ?? (head.xllcenter - res / 2);
        const y0 = head.yllcorner ?? (head.yllcenter - res / 2);
        return { grid: { x0, yTop: y0 + h * res, res, w, h, z } };
    }

    async function parseTiff(buf) {
        if (typeof GeoTIFF === "undefined") throw new Error("geotiff.js is not loaded.");
        const tiff = await GeoTIFF.fromArrayBuffer(buf);
        const image = await tiff.getImage(0);
        const [x0, , , yTop] = image.getBoundingBox();
        const res = image.getResolution()[0];
        const w = image.getWidth(), h = image.getHeight();
        const r = await image.readRasters({ samples: [0], interleave: true });
        const nodata = image.getGDALNoData();
        const z = new Float32Array(w * h);
        for (let i = 0; i < z.length; i++) { const v = r[i]; z[i] = (nodata !== null && v === nodata) || v < -1000 ? NaN : v; }
        return { grid: { x0, yTop, res: Math.abs(res), w, h, z } };
    }

    /* ============================================================
       PLACEMENT (units, axes, origin) -> LV95
       ============================================================ */

    const inLV95 = (e, n) => e > 2.4e6 && e < 2.9e6 && n > 1.0e6 && n < 1.4e6;

    function originFromName(name) {
        const m = name.match(/origin[_-]?(\d{6,7}(?:\.\d+)?)[_-](\d{6,7}(?:\.\d+)?)/i);
        return m ? [+m[1], +m[2]] : null;
    }

    function place(raw, opts) {
        if (raw.grid) {
            const G = raw.grid, f = opts.unit;
            let x0 = G.x0 * f, yTop = G.yTop * f;
            if (!inLV95(x0, yTop)) { x0 += opts.originE; yTop += opts.originN; }
            if (!inLV95(x0, yTop)) throw new Error("The grid is not in LV95 and no origin was given.");
            return { kind: "grid", grid: { ...G, x0, yTop, res: G.res * f }, note: "terrain grid" };
        }

        const T = raw.tris, n = T.length / 3, f = opts.unit;
        const out = new Float64Array(T.length);
        // which axis is north / up: try Z-up, then Y-up (+/-)
        const sample = Math.min(n, 2000);
        const test = map => {
            let ok = 0;
            for (let i = 0; i < sample; i++) {
                const k = Math.floor(i * n / sample) * 3;
                const [e, nn] = map(T[k] * f, T[k + 1] * f, T[k + 2] * f);
                if (inLV95(e, nn)) ok++;
            }
            return ok / sample;
        };
        const variants = [
            ["LV95, Z up", (x, y, z) => [x, y, z]],
            ["LV95, Y up", (x, y, z) => [x, -z, y]],
            ["LV95, Y up", (x, y, z) => [x, z, y]]
        ];
        let map = null, note = "";
        for (const [label, fn] of variants) if (test(fn) > 0.9) { map = fn; note = label; break; }
        if (!map) {
            if (!(opts.originE > 0 && opts.originN > 0)) {
                throw new Error("Local coordinates: enter the origin E / N (or name the file …_origin_E_N…).");
            }
            const yUp = opts.yUp;
            map = (x, y, z) => yUp ? [x + opts.originE, -z + opts.originN, y + opts.height] : [x + opts.originE, y + opts.originN, z + opts.height];
            note = `local, origin ${opts.originE} / ${opts.originN}${yUp ? ", Y up" : ""}`;
        }
        for (let i = 0; i < n; i++) {
            const p = map(T[i * 3] * f, T[i * 3 + 1] * f, T[i * 3 + 2] * f);
            out[i * 3] = p[0]; out[i * 3 + 1] = p[1]; out[i * 3 + 2] = p[2];
        }
        return { kind: "mesh", tris: out, note };
    }

    function bboxOf(m) {
        if (m.kind === "grid") {
            const G = m.grid;
            let zMin = Infinity, zMax = -Infinity;
            for (const v of G.z) if (v === v) { if (v < zMin) zMin = v; if (v > zMax) zMax = v; }
            return { minE: G.x0, maxE: G.x0 + G.w * G.res, minN: G.yTop - G.h * G.res, maxN: G.yTop, zMin, zMax };
        }
        const b = { minE: Infinity, maxE: -Infinity, minN: Infinity, maxN: -Infinity, zMin: Infinity, zMax: -Infinity };
        const T = m.tris;
        for (let k = 0; k < T.length; k += 3) {
            if (T[k] < b.minE) b.minE = T[k]; if (T[k] > b.maxE) b.maxE = T[k];
            if (T[k + 1] < b.minN) b.minN = T[k + 1]; if (T[k + 1] > b.maxN) b.maxN = T[k + 1];
            if (T[k + 2] < b.zMin) b.zMin = T[k + 2]; if (T[k + 2] > b.zMax) b.zMax = T[k + 2];
        }
        return b;
    }

    /* ============================================================
       APPLY to an analysis grid (hydro.js)
       ============================================================ */

    /* top surface of triangles per cell (max z), cells centred at E0 + i*cell */
    function rasterise(T, g) {
        const out = new Float32Array(g.nx * g.ny).fill(NaN);
        const x0 = g.E0 - g.cell / 2, y0 = g.N0 - g.cell / 2;
        for (let t = 0; t + 8 < T.length; t += 9) {
            const ax = T[t], ay = T[t + 1], az = T[t + 2], bx = T[t + 3], by = T[t + 4], bz = T[t + 5], cx = T[t + 6], cy = T[t + 7], cz = T[t + 8];
            const det = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy);
            if (Math.abs(det) < 1e-9) continue;                 // vertical: seen edge-on from above
            const i0 = Math.max(0, Math.floor((Math.min(ax, bx, cx) - x0) / g.cell));
            const i1 = Math.min(g.nx - 1, Math.floor((Math.max(ax, bx, cx) - x0) / g.cell));
            const j0 = Math.max(0, Math.floor((Math.min(ay, by, cy) - y0) / g.cell));
            const j1 = Math.min(g.ny - 1, Math.floor((Math.max(ay, by, cy) - y0) / g.cell));
            for (let j = j0; j <= j1; j++) {
                const py = g.N0 + j * g.cell;
                for (let i = i0; i <= i1; i++) {
                    const px = g.E0 + i * g.cell;
                    const l1 = ((by - cy) * (px - cx) + (cx - bx) * (py - cy)) / det;
                    const l2 = ((cy - ay) * (px - cx) + (ax - cx) * (py - cy)) / det;
                    const l3 = 1 - l1 - l2;
                    if (l1 < -1e-9 || l2 < -1e-9 || l3 < -1e-9) continue;
                    const z = l1 * az + l2 * bz + l3 * cz, k = j * g.nx + i;
                    if (!(out[k] >= z)) out[k] = z;
                }
            }
        }
        return out;
    }

    function sampleGrid(G, e, n) {
        const fx = (e - G.x0) / G.res - 0.5, fy = (G.yTop - n) / G.res - 0.5;
        if (fx < -0.5 || fy < -0.5 || fx > G.w - 0.5 || fy > G.h - 0.5) return NaN;
        const i = Math.max(0, Math.min(G.w - 2, Math.floor(fx))), j = Math.max(0, Math.min(G.h - 2, Math.floor(fy)));
        const u = Math.max(0, Math.min(1, fx - i)), v = Math.max(0, Math.min(1, fy - j));
        const Z = G.z, k = j * G.w + i;
        const a = Z[k], b = Z[k + 1], c = Z[k + G.w], d = Z[k + G.w + 1];
        if (a === a && b === b && c === c && d === d) return (a * (1 - u) + b * u) * (1 - v) + (c * (1 - u) + d * u) * v;
        const near = Z[Math.round(fy) * G.w + Math.round(fx)];
        return near === near ? near : NaN;
    }

    /*
     * g: { E0, N0, cell, nx, ny, z (analysis), building (flags), bare (shown terrain) }
     * replace: model top = ground (z and bare), building flag cleared
     * add:     z = max(z, model), raised cells flagged like buildings
     */
    async function apply(g) {
        const m = state.model;
        const mode = el("design-mode")?.value || "replace";
        let top;
        if (m.kind === "mesh") top = rasterise(m.tris, g);
        else {
            top = new Float32Array(g.nx * g.ny);
            for (let j = 0; j < g.ny; j++) for (let i = 0; i < g.nx; i++) top[j * g.nx + i] = sampleGrid(m.grid, g.E0 + i * g.cell, g.N0 + j * g.cell);
        }
        let cells = 0;
        for (let k = 0; k < top.length; k++) {
            const t = top[k];
            if (!(t === t)) continue;
            cells++;
            if (mode === "add") {
                if (t > g.z[k]) { if (t > g.bare[k] + 0.3) g.building[k] = 1; g.z[k] = t; }
            } else {
                g.z[k] = t; g.bare[k] = t; g.building[k] = 0;
            }
        }
        return { cells, mode, name: m.name };
    }

    /* ============================================================
       3D VIEW AND MAP
       ============================================================ */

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

    function clear3d() {
        if (!state.group) return;
        state.group.parent?.remove(state.group);
        state.group.traverse(o => { o.geometry?.dispose?.(); o.material?.dispose?.(); });
        state.group = null;
    }

    function draw3d() {
        clear3d();
        const m = state.model;
        if (!m || !el("design-show")?.checked || typeof viewer === "undefined" || !viewer?.scene || typeof THREE === "undefined") return;
        if (!state.scene) {
            state.scene = new THREE.Scene();
            state.scene.add(new THREE.HemisphereLight(0xffffff, 0x8a8478, 0.85));
            const sun = new THREE.DirectionalLight(0xffffff, 0.55);
            sun.position.set(0.4, -0.6, 1);
            state.scene.add(sun);
            if (window.swissOverlayScene) window.swissOverlayScene(state.scene, 10);
            else viewer.scene.scene.add(state.scene);
        }
        const b = m.bbox, [dx, dy] = worldOffset();
        const o = [b.minE, b.minN];
        let pos, index = null;
        if (m.kind === "mesh") {
            pos = new Float32Array(m.tris.length);
            for (let k = 0; k < m.tris.length; k += 3) { pos[k] = m.tris[k] - o[0]; pos[k + 1] = m.tris[k + 1] - o[1]; pos[k + 2] = m.tris[k + 2]; }
        } else {
            const G = m.grid, step = Math.max(1, Math.ceil(Math.max(G.w, G.h) / 600));
            const cx = Math.ceil(G.w / step), cy = Math.ceil(G.h / step);
            pos = new Float32Array((cx + 1) * (cy + 1) * 3);
            const ok = new Uint8Array((cx + 1) * (cy + 1));
            for (let q = 0; q <= cy; q++) for (let p = 0; p <= cx; p++) {
                const e = G.x0 + Math.min(G.w, p * step) * G.res, n = G.yTop - Math.min(G.h, q * step) * G.res;
                const z = sampleGrid(G, e, n), v = q * (cx + 1) + p;
                pos.set([e - o[0], n - o[1], z === z ? z : 0], v * 3);
                ok[v] = z === z ? 1 : 0;
            }
            index = [];
            for (let q = 0; q < cy; q++) for (let p = 0; p < cx; p++) {
                const v = q * (cx + 1) + p, a = v, bb = v + 1, c = v + cx + 2, d = v + cx + 1;
                if (ok[a] && ok[bb] && ok[c] && ok[d]) index.push(a, c, bb, a, d, c);
            }
        }
        const geo = new THREE.BufferGeometry();
        (geo.setAttribute || geo.addAttribute).call(geo, "position", new THREE.BufferAttribute(pos, 3));
        if (index) geo.setIndex(index);
        geo.computeVertexNormals();
        const mesh = new THREE.Mesh(geo, new THREE.MeshLambertMaterial({ color: 0xd9d4ca, side: THREE.DoubleSide }));
        const group = new THREE.Group();
        group.name = "swiss-design";
        group.position.set(o[0] + dx, o[1] + dy, 0);
        group.add(mesh);
        state.scene.add(group);
        state.group = group;
        window.ATMO?.invalidate?.();
    }

    function drawMap() {
        if (typeof map === "undefined" || !map || typeof L === "undefined") return;
        if (state.mapLayer) { map.removeLayer(state.mapLayer); state.mapLayer = null; }
        const m = state.model;
        if (!m) return;
        const b = m.bbox;
        const ll = [[b.minE, b.minN], [b.maxE, b.minN], [b.maxE, b.maxN], [b.minE, b.maxN]]
            .map(p => { const [lon, lat] = proj4("EPSG:2056", "EPSG:4326", p); return [lat, lon]; });
        state.mapLayer = L.polygon(ll, { color: "#e76f51", weight: 2, fillOpacity: 0.08, dashArray: "4 3" })
            .bindTooltip(`Own model: ${m.name}`, { sticky: true }).addTo(map);
    }

    /* ============================================================
       UI
       ============================================================ */

    async function load(file) {
        try {
            info(`Reading ${file.name}…`);
            const name = file.name, ext = name.split(".").pop().toLowerCase();
            const buf = await file.arrayBuffer();
            let raw;
            if (ext === "stl") raw = parseStl(buf);
            else if (ext === "obj") raw = parseObj(new TextDecoder().decode(buf));
            else if (ext === "asc") raw = parseAsc(new TextDecoder().decode(buf));
            else if (ext === "tif" || ext === "tiff") raw = await parseTiff(buf);
            else throw new Error("Use STL, OBJ, GeoTIFF or ESRI ASCII grid (.asc).");

            const fromName = originFromName(name);
            if (fromName && !Number(el("design-origin-e")?.value)) {
                el("design-origin-e").value = fromName[0];
                el("design-origin-n").value = fromName[1];
            }
            const m = place(raw, {
                unit: Number(el("design-unit")?.value || 1),
                originE: Number(el("design-origin-e")?.value || 0),
                originN: Number(el("design-origin-n")?.value || 0),
                height: Number(el("design-origin-h")?.value || 0),
                yUp: !!el("design-yup")?.checked
            });
            m.name = name;
            m.raw = raw;
            m.bbox = bboxOf(m);
            state.model = m;
            const b = m.bbox;
            const size = `${Math.round(b.maxE - b.minE)} × ${Math.round(b.maxN - b.minN)} m, heights ${b.zMin.toFixed(1)} – ${b.zMax.toFixed(1)} m`;
            info(`${name}: ${m.kind === "mesh" ? (m.tris.length / 9).toLocaleString("de-CH") + " triangles" : m.grid.w + " × " + m.grid.h + " cells"}, ` +
                `${size} (${m.note}). The water analysis now uses it – area “Own model” or Auto.`);
            if (b.zMax < 200 && m.kind === "mesh") info(el("design-info").textContent + " Note: heights look local (< 200 m) – set the base height.");
            drawMap();
            draw3d();
            if (typeof map !== "undefined" && map) {
                const c = proj4("EPSG:2056", "EPSG:4326", [(b.minE + b.maxE) / 2, (b.minN + b.maxN) / 2]);
                map.setView([c[1], c[0]], Math.max(map.getZoom(), 15));
            }
            updateButtons();
        } catch (error) {
            console.error("[design]", error);
            info(error.message);
        }
    }

    function reapply() {
        // placement options changed: place the raw model again
        const m = state.model;
        if (!m?.raw) return;
        try {
            const again = place(m.raw, {
                unit: Number(el("design-unit")?.value || 1),
                originE: Number(el("design-origin-e")?.value || 0),
                originN: Number(el("design-origin-n")?.value || 0),
                height: Number(el("design-origin-h")?.value || 0),
                yUp: !!el("design-yup")?.checked
            });
            Object.assign(m, again, { name: m.name, raw: m.raw });
            m.bbox = bboxOf(m);
            drawMap();
            draw3d();
            info(`${m.name}: placed again (${m.note}).`);
        } catch (error) {
            info(error.message);
        }
    }

    function remove() {
        state.model = null;
        clear3d();
        drawMap();
        if (el("design-file")) el("design-file").value = "";
        info("No own model.");
        updateButtons();
    }

    function updateButtons() {
        if (el("design-remove")) el("design-remove").disabled = !state.model;
    }

    function init() {
        el("design-file")?.addEventListener("change", e => { const f = e.target.files?.[0]; if (f) load(f); });
        el("design-remove")?.addEventListener("click", remove);
        el("design-show")?.addEventListener("change", draw3d);
        for (const id of ["design-unit", "design-origin-e", "design-origin-n", "design-origin-h", "design-yup"]) {
            el(id)?.addEventListener("change", reapply);
        }
        // follow the point cloud (its offset decides where the model goes)
        let seen = null;
        setInterval(() => {
            const cloud = typeof currentPointCloud !== "undefined" ? currentPointCloud : null;
            if (cloud !== seen) { seen = cloud; if (state.model) draw3d(); }
        }, 1500);
        updateButtons();
    }

    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
    else init();

    window.swissDesign = {
        active: () => !!state.model && el("design-use")?.checked !== false,
        bbox: () => state.model?.bbox || null,
        apply,
        model: () => state.model,
        _test: { parseStl, parseObj, parseAsc, place, bboxOf, rasterise, originFromName, load }
    };
})();
