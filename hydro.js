/*
 * Swiss LiDAR Viewer - surface water (Oberflächenabfluss)
 *
 * Own analysis from swissALTI3D (0.5 m terrain, optionally with
 * swissBUILDINGS3D as obstacles):
 *
 *   depressions   Priority-Flood + epsilon (Barnes et al. 2014): every cell
 *                 drains; the filled depth is the ponding depth (Senken)
 *   directions    D8, steepest descent on the filled surface
 *   accumulation  D8 for flow lines, MFD (Freeman, p = 1.1) for the maps
 *   flow lines    cells with upstream area >= threshold, segmented at
 *                 confluences, Strahler order
 *   drop path     from any point downhill to where the water leaves
 *   catchment     every cell draining to a point (snapped to the flow line)
 *   maps          flow accumulation, ponding depth, wetness index, slope
 *
 * Official: BAFU Gefährdungskarte Oberflächenabfluss (WMS), on the map and
 * draped on the terrain.
 *
 * Shown on the map and in 3D (on the terrain); exported in LV95 as DXF (2D
 * or 3D on the terrain), GeoJSON, georeferenced PNG + PGW, and ESRI ASCII
 * grid of the map values.
 *
 * Indicative only: no rain, infiltration, sewers, culverts or kerbs.
 */

(function () {
    "use strict";

    /* ============================================================
       CORE (pure; runs in a Web Worker and on the main thread)
       ============================================================ */

    function hydroCore() {
        const EPS = 1e-5;                               // m: Priority-Flood epsilon (filled in Float64)
        const DI = [1, 1, 0, -1, -1, -1, 0, 1];
        const DJ = [0, 1, 1, 1, 0, -1, -1, -1];
        const DIST = [1, Math.SQRT2, 1, Math.SQRT2, 1, Math.SQRT2, 1, Math.SQRT2];

        /* binary min-heap on (key, value) in typed arrays; grows as needed */
        function Heap(capacity) {
            let keys = new Float64Array(capacity), vals = new Int32Array(capacity);
            let n = 0;
            return {
                get size() { return n; },
                push(k, v) {
                    if (n === keys.length) {
                        const k2 = new Float64Array(n * 2), v2 = new Int32Array(n * 2);
                        k2.set(keys); v2.set(vals); keys = k2; vals = v2;
                    }
                    let i = n++;
                    while (i > 0) {
                        const p = (i - 1) >> 1;
                        if (keys[p] <= k) break;
                        keys[i] = keys[p]; vals[i] = vals[p]; i = p;
                    }
                    keys[i] = k; vals[i] = v;
                },
                pop() {
                    const top = vals[0], k = keys[--n], v = vals[n];
                    let i = 0;
                    for (;;) {
                        let c = 2 * i + 1;
                        if (c >= n) break;
                        if (c + 1 < n && keys[c + 1] < keys[c]) c++;
                        if (keys[c] >= k) break;
                        keys[i] = keys[c]; vals[i] = vals[c]; i = c;
                    }
                    keys[i] = k; vals[i] = v;
                    return top;
                }
            };
        }

        /*
         * z: Float32Array heights (NaN = no data), row-major, j = north index
         * (row 0 = south). Returns typed arrays for everything downstream.
         */
        function analyse(z, nx, ny, cell) {
            const N = nx * ny;
            const filled = new Float64Array(N);
            const closed = new Uint8Array(N);
            const order = new Int32Array(N);
            const heap = Heap(Math.min(N, 1 << 20));
            let count = 0;

            const valid = k => z[k] === z[k];

            // seeds: border cells and cells next to no-data
            for (let j = 0; j < ny; j++) {
                for (let i = 0; i < nx; i++) {
                    const k = j * nx + i;
                    if (!valid(k)) { closed[k] = 1; continue; }
                    let edge = i === 0 || j === 0 || i === nx - 1 || j === ny - 1;
                    if (!edge) {
                        for (let d = 0; d < 8 && !edge; d++) if (!valid((j + DJ[d]) * nx + i + DI[d])) edge = true;
                    }
                    if (edge) { closed[k] = 1; filled[k] = z[k]; heap.push(z[k], k); }
                }
            }

            while (heap.size) {
                const c = heap.pop();
                order[count++] = c;
                const ci = c % nx, cj = (c / nx) | 0, fc = filled[c];
                for (let d = 0; d < 8; d++) {
                    const i = ci + DI[d], j = cj + DJ[d];
                    if (i < 0 || j < 0 || i >= nx || j >= ny) continue;
                    const n = j * nx + i;
                    if (closed[n]) continue;
                    closed[n] = 1;
                    filled[n] = z[n] > fc ? z[n] : fc + EPS;
                    heap.push(filled[n], n);
                }
            }

            // D8 on the filled surface
            const dir = new Int32Array(N).fill(-1);
            for (let c = 0; c < N; c++) {
                if (!valid(c)) continue;
                const ci = c % nx, cj = (c / nx) | 0;
                let best = 0, to = -1;
                for (let d = 0; d < 8; d++) {
                    const i = ci + DI[d], j = cj + DJ[d];
                    if (i < 0 || j < 0 || i >= nx || j >= ny) continue;
                    const n = j * nx + i;
                    if (!valid(n)) continue;
                    const s = (filled[c] - filled[n]) / DIST[d];
                    if (s > best) { best = s; to = n; }
                }
                dir[c] = to;
            }

            // accumulation, upstream first (reverse pop order)
            const a0 = cell * cell;
            const acc = new Float32Array(N), accM = new Float32Array(N);
            for (let k = 0; k < count; k++) { acc[order[k]] = a0; accM[order[k]] = a0; }
            const w = new Float64Array(8);
            for (let k = count - 1; k >= 0; k--) {
                const c = order[k];
                if (dir[c] >= 0) acc[dir[c]] += acc[c];

                // MFD (Freeman 1991, p = 1.1)
                const ci = c % nx, cj = (c / nx) | 0;
                let sum = 0;
                for (let d = 0; d < 8; d++) {
                    w[d] = 0;
                    const i = ci + DI[d], j = cj + DJ[d];
                    if (i < 0 || j < 0 || i >= nx || j >= ny) continue;
                    const n = j * nx + i;
                    if (!valid(n)) continue;
                    const s = (filled[c] - filled[n]) / (DIST[d] * cell);
                    if (s > 0) { w[d] = Math.pow(s, 1.1) * (d & 1 ? 0.354 : 0.5); sum += w[d]; }
                }
                if (sum > 0) {
                    for (let d = 0; d < 8; d++) if (w[d] > 0) accM[(cj + DJ[d]) * nx + ci + DI[d]] += accM[c] * w[d] / sum;
                }
            }

            // slope (Horn) on the terrain, ponding depth, wetness index
            const slope = new Float32Array(N), depth = new Float32Array(N), twi = new Float32Array(N);
            const at = (i, j, fallback) => {
                if (i < 0) i = 0; if (j < 0) j = 0; if (i >= nx) i = nx - 1; if (j >= ny) j = ny - 1;
                const v = z[j * nx + i];
                return v === v ? v : fallback;
            };
            for (let j = 0; j < ny; j++) {
                for (let i = 0; i < nx; i++) {
                    const c = j * nx + i, h = z[c];
                    if (!(h === h)) { slope[c] = NaN; depth[c] = NaN; twi[c] = NaN; continue; }
                    const dzdx = ((at(i + 1, j + 1, h) + 2 * at(i + 1, j, h) + at(i + 1, j - 1, h)) -
                                  (at(i - 1, j + 1, h) + 2 * at(i - 1, j, h) + at(i - 1, j - 1, h))) / (8 * cell);
                    const dzdy = ((at(i - 1, j + 1, h) + 2 * at(i, j + 1, h) + at(i + 1, j + 1, h)) -
                                  (at(i - 1, j - 1, h) + 2 * at(i, j - 1, h) + at(i + 1, j - 1, h))) / (8 * cell);
                    const tan = Math.hypot(dzdx, dzdy);
                    slope[c] = Math.atan(tan) * 180 / Math.PI;
                    const dd = filled[c] - h;
                    depth[c] = dd > 0.005 ? dd : 0;
                    twi[c] = Math.log(accM[c] / cell / Math.max(tan, 0.001));
                }
            }

            return {
                nx, ny, cell, count,
                filled: Float32Array.from(filled), dir, acc, accM, slope, depth, twi,
                order: order.subarray(0, count)
            };
        }

        /* Flow lines: D8 cells with upstream area >= threshold, cut at confluences. */
        function streams(r, threshold) {
            const { nx, dir, acc, order } = r;
            const N = dir.length;
            const isS = new Uint8Array(N), inflow = new Uint8Array(N);
            for (let c = 0; c < N; c++) if (acc[c] >= threshold) isS[c] = 1;
            for (let c = 0; c < N; c++) if (isS[c] && dir[c] >= 0 && isS[dir[c]]) inflow[dir[c]]++;

            // Strahler, upstream first
            const ord = new Uint8Array(N), maxIn = new Uint8Array(N), nMax = new Uint8Array(N);
            for (let k = order.length - 1; k >= 0; k--) {
                const c = order[k];
                if (!isS[c]) continue;
                ord[c] = maxIn[c] === 0 ? 1 : (nMax[c] >= 2 ? maxIn[c] + 1 : maxIn[c]);
                const d = dir[c];
                if (d >= 0 && isS[d]) {
                    if (ord[c] > maxIn[d]) { maxIn[d] = ord[c]; nMax[d] = 1; } else if (ord[c] === maxIn[d]) nMax[d]++;
                }
            }

            const out = [];
            for (let s = 0; s < N; s++) {
                if (!isS[s] || inflow[s] === 1) continue;           // starts: heads and confluences
                const cells = [s];
                let c = dir[s];
                while (c >= 0 && isS[c]) {
                    cells.push(c);
                    if (inflow[c] !== 1) break;                      // next confluence: segment ends here
                    c = dir[c];
                }
                if (cells.length > 1) out.push({ cells, order: ord[s], area: acc[cells[cells.length - 1]] });
            }
            return out;
        }

        function tracePath(r, start) {
            const cells = [start];
            const seen = new Set([start]);
            let c = r.dir[start];
            while (c >= 0 && !seen.has(c) && cells.length < 1e6) { cells.push(c); seen.add(c); c = r.dir[c]; }
            return cells;
        }

        /* Upstream cells of outlet (pop order: downstream cells come first). */
        function catchment(r, outlet) {
            const mask = new Uint8Array(r.dir.length);
            mask[outlet] = 1;
            let n = 1;
            for (let k = 0; k < r.order.length; k++) {
                const c = r.order[k], d = r.dir[c];
                if (d >= 0 && mask[d] && !mask[c]) { mask[c] = 1; n++; }
            }
            return { mask, cells: n };
        }

        /*
         * Ponds: connected cells (4-neighbours) that the filled surface lies
         * above, i.e. that hold water up to the spill point. A pond is listed
         * if it is deeper than minDepth somewhere and holds >= minVolume; its
         * volume includes the shallow rim. Per pond: bounding box, spill
         * level, capacity, max depth, area and upstream area (D8 accumulation
         * where the water leaves it = everything that drains through it).
         */
        function sinks(r, minDepth, minVolume) {
            const { nx, ny, cell, depth, filled, acc } = r;
            const N = nx * ny, label = new Int32Array(N).fill(-1), out = [];
            const stack = new Int32Array(N);
            const a = cell * cell;
            for (let s = 0; s < N; s++) {
                if (label[s] >= 0 || !(depth[s] > 0)) continue;
                const id = out.length;
                let top = 0, n = 0, vol = 0, max = 0, level = -Infinity, up = 0;
                let i0 = nx, i1 = -1, j0 = ny, j1 = -1;
                stack[top++] = s; label[s] = id;
                while (top) {
                    const c = stack[--top];
                    n++; vol += depth[c];
                    if (depth[c] > max) max = depth[c];
                    if (filled[c] > level) level = filled[c];
                    if (acc[c] > up) up = acc[c];
                    const ci = c % nx, cj = (c / nx) | 0;
                    if (ci < i0) i0 = ci; if (ci > i1) i1 = ci; if (cj < j0) j0 = cj; if (cj > j1) j1 = cj;
                    for (let d = 0; d < 8; d += 2) {
                        const i = ci + DI[d], j = cj + DJ[d];
                        if (i < 0 || j < 0 || i >= nx || j >= ny) continue;
                        const k = j * nx + i;
                        if (label[k] < 0 && depth[k] > 0) { label[k] = id; stack[top++] = k; }
                    }
                }
                out.push({ id, cells: n, area: n * a, volume: vol * a, maxDepth: max, level, upstream: up, i0, i1, j0, j1 });
            }
            return { label, list: out.filter(p => p.maxDepth >= minDepth && p.volume >= minVolume) };
        }

        /*
         * Outline of a mask as closed rings in corner coordinates (ci, cj),
         * inside on the left (counter-clockwise outer rings).
         */
        function rings(mask, nx, ny, test = v => v) {
            const W = nx + 1;
            const next = new Map();
            const add = (a, b) => { const l = next.get(a); if (l) l.push(b); else next.set(a, [b]); };
            const inside = (i, j) => i >= 0 && j >= 0 && i < nx && j < ny && test(mask[j * nx + i]);
            for (let j = 0; j < ny; j++) {
                for (let i = 0; i < nx; i++) {
                    if (!inside(i, j)) continue;
                    if (!inside(i, j - 1)) add(j * W + i, j * W + i + 1);                     // south side, eastward
                    if (!inside(i + 1, j)) add(j * W + i + 1, (j + 1) * W + i + 1);           // east side, northward
                    if (!inside(i, j + 1)) add((j + 1) * W + i + 1, (j + 1) * W + i);         // north side, westward
                    if (!inside(i - 1, j)) add((j + 1) * W + i, j * W + i);                   // west side, southward
                }
            }
            const out = [];
            for (const [start] of next) {
                while (next.get(start)?.length) {
                    const ring = [];
                    let a = start;
                    for (let guard = 0; guard < 4 * nx * ny + 8; guard++) {
                        const l = next.get(a);
                        if (!l || !l.length) break;
                        const b = l.pop();
                        if (!l.length) next.delete(a);
                        ring.push([a % W, (a / W) | 0]);
                        a = b;
                        if (a === start) break;
                    }
                    if (ring.length >= 3) out.push(ring);
                }
            }
            return out;
        }

        return { analyse, streams, tracePath, catchment, sinks, rings };
    }

    const CORE = hydroCore();

    /* one render hook for all overlay scenes (water, own model) */
    function swissOverlayScene(scene, order) {
        const L = window.swissOverlays || (window.swissOverlays = { list: [], hooked: false });
        L.list.push({ scene, order });
        L.list.sort((a, b) => a.order - b.order);
        if (!L.hooked && typeof viewer !== "undefined" && viewer?.addEventListener) {
            viewer.addEventListener("render.pass.scene", event => {
                if (event.renderTarget) return;
                const r = viewer.renderer, autoClear = r.autoClear, camera = viewer.scene.getActiveCamera();
                r.autoClear = false;
                for (const it of L.list) if (it.scene.children.length) r.render(it.scene, camera);
                r.autoClear = autoClear;
            });
            L.hooked = true;
        }
    }
    window.swissOverlayScene = swissOverlayScene;

    /* Analysis in a Web Worker (falls back to the main thread). */
    function analyseAsync(z, nx, ny, cell) {
        return new Promise(resolve => {
            let worker = null;
            try {
                const src = `const core = (${hydroCore.toString()})();
                    onmessage = e => {
                        const { z, nx, ny, cell } = e.data;
                        const r = core.analyse(z, nx, ny, cell);
                        postMessage(r, [r.filled.buffer, r.dir.buffer, r.acc.buffer, r.accM.buffer,
                            r.slope.buffer, r.depth.buffer, r.twi.buffer]);
                    };`;
                const url = URL.createObjectURL(new Blob([src], { type: "text/javascript" }));
                worker = new Worker(url);
                URL.revokeObjectURL(url);
            } catch (error) {
                worker = null;
            }
            if (!worker) { resolve(CORE.analyse(z, nx, ny, cell)); return; }
            worker.onmessage = e => { worker.terminate(); resolve(e.data); };
            worker.onerror = e => {
                console.warn("[hydro] worker failed, main thread:", e.message);
                worker.terminate();
                resolve(CORE.analyse(z, nx, ny, cell));
            };
            worker.postMessage({ z, nx, ny, cell });
        });
    }

    /* ============================================================
       GEOMETRY HELPERS
       ============================================================ */

    function chaikin(pts, iterations = 2) {
        let p = pts;
        for (let it = 0; it < iterations && p.length > 2; it++) {
            const q = [p[0]];
            for (let k = 0; k + 1 < p.length; k++) {
                const a = p[k], b = p[k + 1];
                q.push([0.75 * a[0] + 0.25 * b[0], 0.75 * a[1] + 0.25 * b[1]],
                       [0.25 * a[0] + 0.75 * b[0], 0.25 * a[1] + 0.75 * b[1]]);
            }
            q.push(p[p.length - 1]);
            p = q;
        }
        return p;
    }

    /* Douglas-Peucker for open (closed = false) or closed rings. */
    function simplify(pts, tol, closed = false) {
        if (pts.length < 4) return pts;
        const work = closed ? [...pts, pts[0]] : pts;
        const keep = new Uint8Array(work.length);
        keep[0] = keep[work.length - 1] = 1;
        const stack = [[0, work.length - 1]];
        while (stack.length) {
            const [a, b] = stack.pop();
            const [ax, ay] = work[a], [bx, by] = work[b];
            const L = Math.hypot(bx - ax, by - ay) || 1e-12;
            let best = -1, dmax = tol;
            for (let k = a + 1; k < b; k++) {
                const d = Math.abs((bx - ax) * (ay - work[k][1]) - (ax - work[k][0]) * (by - ay)) / L;
                if (d > dmax) { dmax = d; best = k; }
            }
            if (best > 0) { keep[best] = 1; stack.push([a, best], [best, b]); }
        }
        const out = work.filter((_, k) => keep[k]);
        if (closed) out.pop();
        return out.length >= (closed ? 3 : 2) ? out : pts;
    }

    function ringArea(r) {
        let s = 0;
        for (let i = 0, j = r.length - 1; i < r.length; j = i++) s += (r[j][0] - r[i][0]) * (r[j][1] + r[i][1]);
        return s / 2;
    }

    function lineLength(p) {
        let s = 0;
        for (let k = 1; k < p.length; k++) s += Math.hypot(p[k][0] - p[k - 1][0], p[k][1] - p[k - 1][1]);
        return s;
    }

    /* ============================================================
       STATE AND SETTINGS
       ============================================================ */

    const BAFU_LAYER = "ch.bafu.gefaehrdungskarte-oberflaechenabfluss";
    const WMS_URL = "https://wms.geo.admin.ch/";
    const MAX_CELLS = 12e6;          // ~100 km² at 3 m; memory in the worker ~1.2 GB
    const MAX_TILES = 121;           // 10 × 10 km, not aligned to the km grid
    const DETAIL_TILES = 9;          // up to 3 × 3 km: 0.5 m terrain and buildings

    const state = {
        grid: null,          // { E0, N0, cell, nx, ny, z (analysis), terrain (bare), building (Uint8) }
        res: null,
        lines: [],           // { kind: flow|path, pts, order, area, length }
        polys: [],           // { kind: catchment|sink, rings, area, volume, maxDepth }
        sinkInfo: null,
        mapLayer: null, overlayLayer: null, bafuLayer: null,
        group3d: null,
        bafuImage: null,
        busy: false,
        pick: null,
        scene3d: null,
        hooked: false,
        carrier: null,
        offset: null,
        cloudSeen: null
    };

    const el = id => document.getElementById(id);
    const info = text => { if (el("hydro-info")) el("hydro-info").textContent = text; };
    const status = text => { if (typeof setStatus === "function") setStatus(text); };

    function opt(id, fallback) {
        const v = el(id)?.value;
        return v === undefined || v === "" ? fallback : v;
    }

    function threshold() { return Number(opt("hydro-threshold", 1000)); }

    /* ============================================================
       ANALYSIS AREA AND TERRAIN
       ============================================================ */

    function chosenArea() {
        const which = opt("hydro-area", "auto");
        if (which === "area") {
            const b = window.swissArea?.bbox?.();
            if (!b) throw new Error("No area drawn: use “Draw area” in Map and search (left).");
            return { ...b, label: "drawn area (bounding box)" };
        }
        const model = window.swissDesign?.bbox?.();
        if (which === "model" || (which === "auto" && model && window.swissDesign?.active())) {
            if (!model) throw new Error("No own model loaded (left panel “Own model”).");
            const m = Number(opt("hydro-model-margin", 200));
            return { minE: model.minE - m, maxE: model.maxE + m, minN: model.minN - m, maxN: model.maxN + m, label: "own model + " + m + " m" };
        }
        const printArea = window.swissPrint?.area;
        const hasPrint = printArea && printArea.cE === printArea.cE;
        if ((which === "print" || which === "auto") && hasPrint) {
            return { minE: printArea.cE - printArea.w / 2, maxE: printArea.cE + printArea.w / 2, minN: printArea.cN - printArea.h / 2, maxN: printArea.cN + printArea.h / 2, label: "print area" };
        }
        if ((which === "tile" || which === "auto") && currentTile && typeof swissTileExtentLV95 === "function") {
            return { ...swissTileExtentLV95(0), label: "tile" };
        }
        if (!map) throw new Error("No area: select a tile, set a print area or open the map.");
        const bb = map.getBounds();
        const c = [bb.getSouthWest(), bb.getNorthWest(), bb.getNorthEast(), bb.getSouthEast()]
            .map(p => proj4("EPSG:4326", "EPSG:2056", [p.lng, p.lat]));
        return {
            minE: Math.min(...c.map(p => p[0])), maxE: Math.max(...c.map(p => p[0])),
            minN: Math.min(...c.map(p => p[1])), maxN: Math.max(...c.map(p => p[1])), label: "map view"
        };
    }

    function kmTiles(b) {
        return (Math.floor((b.maxE - 1e-6) / 1000) - Math.floor(b.minE / 1000) + 1) *
               (Math.floor((b.maxN - 1e-6) / 1000) - Math.floor(b.minN / 1000) + 1);
    }

    /* Finest grid that fits: 0.5 m small areas, 1 m up to 3 × 3 km, then 2 – 5 m. */
    function chooseCell(b) {
        const w = b.maxE - b.minE, h = b.maxN - b.minN, tiles = kmTiles(b);
        const fits = c => (w / c) * (h / c) <= MAX_CELLS && (c >= 2 || tiles <= DETAIL_TILES);
        const v = opt("hydro-res", "auto");
        if (v !== "auto") {
            const c = Number(v);
            if (!fits(c)) throw new Error(`${c} m is too fine for this area (${tiles} km tiles) – choose a coarser resolution or Auto.`);
            return c;
        }
        for (const c of [0.5, 1, 2, 3, 4, 5, 10]) if (fits(c) && (c >= 1 || w * h <= 0.4e6)) return c;
        return 10;
    }

    async function buildGrid() {
        const b = chosenArea();
        const tiles = kmTiles(b);
        if (tiles > MAX_TILES) throw new Error(`Area too large (${tiles} km tiles): at most about 10 × 10 km.`);
        const cell = chooseCell(b);
        const w = b.maxE - b.minE, h = b.maxN - b.minN;
        const nx = Math.floor(w / cell), ny = Math.floor(h / cell);

        status("Loading swissALTI3D…");
        const terrain = await swissLoadAltiArea(b, cell < 2 ? 0.5 : 2, text => status(text), MAX_TILES);
        if (terrain.missing === terrain.tiles) throw new Error("No swissALTI3D terrain for this area.");

        const E0 = b.minE + cell / 2, N0 = b.minN + cell / 2;
        const bare = new Float32Array(nx * ny);
        for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) bare[j * nx + i] = terrain.at(E0 + i * cell, N0 + j * cell);

        const z = Float32Array.from(bare);
        const building = new Uint8Array(nx * ny);
        let notes = [];

        if (el("hydro-buildings")?.checked && window.swissBuildings3D?.loadBuildings) {
            if (tiles > DETAIL_TILES) {
                notes.push("buildings left out (only up to 3 × 3 km)");
            } else {
                try {
                    // without roof overhangs: water runs along the walls, not under the eaves
                    const B = await window.swissBuildings3D.loadBuildings({ area: b, terrainAt: (e, n) => terrain.at(e, n), onProgress: t => status(t), lod: "flush" });
                    const grid = { minE: b.minE, minN: b.minN, cell, nx, ny };
                    window.swissSurfaces.rasteriseTriangles(B.triangles, grid);
                    const shift = window.swissSurfaces?.current()?.check?.shift || 0;
                    let n = 0;
                    for (let k = 0; k < z.length; k++) {
                        const r = grid.z[k] + shift;
                        if (r === r && r > z[k] + 0.5) { z[k] = r; building[k] = 1; n++; }
                    }
                    notes.push(`${(n * cell * cell).toLocaleString("de-CH")} m² of buildings as obstacles`);
                } catch (error) {
                    console.warn("[hydro] buildings:", error);
                    notes.push("buildings could not be loaded");
                }
            }
        }

        // own model (design intervention): replaces or raises the terrain
        if (window.swissDesign?.active()) {
            status("Applying own model…");
            const r = await window.swissDesign.apply({ E0, N0, cell, nx, ny, z, building, bare });
            notes.push(`own model “${r.name}” ${r.mode === "add" ? "added" : "replaces the terrain"} on ${fmtArea(r.cells * cell * cell)}`);
        }

        return { E0, N0, cell, nx, ny, z, terrain: bare, building, area: b, buildingNote: notes.length ? ", " + notes.join(", ") : "" };
    }

    async function analyse() {
        if (state.busy) return;
        state.busy = true;
        updateButtons();
        try {
            const g = await buildGrid();
            status(`Analysing ${g.nx} × ${g.ny} cells…`);
            info(`Analysing ${(g.nx * g.ny / 1e6).toFixed(1)} M cells at ${g.cell} m…`);
            const t0 = performance.now();
            const res = await analyseAsync(Float32Array.from(g.z), g.nx, g.ny, g.cell);
            state.grid = g;
            state.res = res;
            state.lines = state.lines.filter(l => l.kind !== "flow");
            state.polys = [];
            buildStreams();
            buildSinks();
            state.bafuImage = null;
            refresh();
            const s = ((performance.now() - t0) / 1000).toFixed(1);
            info(`${g.area.label}: ${Math.round(g.nx * g.cell)} × ${Math.round(g.ny * g.cell)} m at ${g.cell} m${g.buildingNote}. ` +
                `${state.lines.filter(l => l.kind === "flow").length} flow lines, ${state.sinkInfo.count} pond${state.sinkInfo.count === 1 ? "" : "s"} ` +
                `(${Math.round(state.sinkInfo.volume).toLocaleString("de-CH")} m³ capacity). ${s} s. ` +
                "Catchments stop at the area edge – include the terrain uphill.");
            status("Water analysis ready.");
        } catch (error) {
            console.error("[hydro]", error);
            info(error.message);
            status(`Water analysis failed: ${error.message}`);
        } finally {
            state.busy = false;
            updateButtons();
        }
    }

    /* grid index -> LV95 */
    const cellE = (g, k) => g.E0 + (k % g.nx) * g.cell;
    const cellN = (g, k) => g.N0 + ((k / g.nx) | 0) * g.cell;

    function cellAt(e, n) {
        const g = state.grid;
        const i = Math.round((e - g.E0) / g.cell), j = Math.round((n - g.N0) / g.cell);
        if (i < 0 || j < 0 || i >= g.nx || j >= g.ny) return -1;
        return j * g.nx + i;
    }

    function cellsToLine(cells) {
        const g = state.grid;
        const pts = cells.map(k => [cellE(g, k), cellN(g, k)]);
        return el("hydro-smooth")?.checked !== false ? chaikin(simplify(pts, g.cell * 0.3)) : pts;
    }

    function cornerRings(rings) {
        const g = state.grid;
        const x0 = g.E0 - g.cell / 2, y0 = g.N0 - g.cell / 2;
        return rings
            .map(r => simplify(r.map(([i, j]) => [x0 + i * g.cell, y0 + j * g.cell]), g.cell * 0.72, true))
            .filter(r => Math.abs(ringArea(r)) >= g.cell * g.cell * 0.5);
    }

    function buildStreams() {
        const segs = CORE.streams(state.res, threshold());
        state.lines = state.lines.filter(l => l.kind !== "flow");
        for (const s of segs) {
            state.lines.push({ kind: "flow", pts: cellsToLine(s.cells), order: s.order, area: s.area });
        }
    }

    /* ============================================================
       PONDS
       ============================================================
       Capacity: the depression-filled surface lies above the terrain in
       closed hollows; water collects there until it spills over the lowest
       point of the rim. capacity = Σ (spill level – terrain) × cell area.
       That is pure geometry – it does not depend on rain.

       Rain scenario (optional estimate): everything that drains through
       the pond (its upstream area A, from the D8 accumulation) delivers
       A × rain × runoff coefficient. The pond fills up to its capacity;
       the rest overflows. Rain needed to fill it = capacity / (A × coef).
       No infiltration over time, sewers or upstream retention (on the safe
       side for the ponds, i.e. they fill rather too quickly).
    */

    function scenario() {
        return { rain: Math.max(0, Number(opt("hydro-rain", 50))), coef: Math.min(1, Math.max(0, Number(opt("hydro-coef", 0.5)))) };
    }

    /* cells of a pond (indices into the grid) */
    function pondCells(p) {
        const g = state.grid, label = state.sinkLabel, out = [];
        for (let j = p.j0; j <= p.j1; j++) for (let i = p.i0; i <= p.i1; i++) {
            const k = j * g.nx + i;
            if (label[k] === p.lid) out.push(k);
        }
        return out;
    }

    /* water level that holds `volume` (bisection between the bottom and the spill level) */
    function levelFor(p, volume) {
        const g = state.grid, a = g.cell * g.cell, cells = pondCells(p);
        if (volume >= p.volume) return p.level;
        let lo = Infinity;
        for (const k of cells) if (g.z[k] < lo) lo = g.z[k];
        let hi = p.level;
        for (let it = 0; it < 40; it++) {
            const m = (lo + hi) / 2;
            let v = 0;
            for (const k of cells) if (m > g.z[k]) v += (m - g.z[k]) * a;
            if (v < volume) lo = m; else hi = m;
        }
        return (lo + hi) / 2;
    }

    function pondScenario(p) {
        const { rain, coef } = scenario();
        const inflow = p.upstream * rain / 1000 * coef;
        const stored = Math.min(p.volume, inflow);
        return {
            inflow, stored,
            overflow: Math.max(0, inflow - p.volume),
            fillPct: p.volume > 0 ? 100 * stored / p.volume : 0,
            rainToFill: coef > 0 && p.upstream > 0 ? p.volume / (p.upstream * coef) * 1000 : Infinity,
            level: stored >= p.volume ? p.level : levelFor(p, stored)
        };
    }

    function buildSinks() {
        const minDepth = Number(opt("hydro-sink-depth", 0.1));
        const s = CORE.sinks(state.res, minDepth, Number(opt("hydro-sink-volume", 1)));
        const g = state.grid;
        state.sinkLabel = s.label;
        state.polys = state.polys.filter(p => p.kind !== "sink");
        const list = s.list.sort((a, b) => b.volume - a.volume);
        let volume = 0;
        list.forEach((p, n) => {
            // outline from a crop around the pond (fast on large grids)
            const i0 = Math.max(0, p.i0 - 1), j0 = Math.max(0, p.j0 - 1);
            const w = Math.min(g.nx - 1, p.i1 + 1) - i0 + 1, h = Math.min(g.ny - 1, p.j1 + 1) - j0 + 1;
            const crop = new Uint8Array(w * h);
            for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) crop[j * w + i] = s.label[(j0 + j) * g.nx + i0 + i] === p.id ? 1 : 0;
            const rings = cornerRings(CORE.rings(crop, w, h).map(r => r.map(([a, b]) => [a + i0, b + j0])));
            if (!rings.length) return;
            const k = Math.round((p.j0 + p.j1) / 2) * g.nx + Math.round((p.i0 + p.i1) / 2);
            volume += p.volume;
            state.polys.push({
                kind: "sink", name: `P${n + 1}`, lid: p.id, rings,
                area: p.area, volume: p.volume, maxDepth: p.maxDepth, level: p.level, upstream: p.upstream,
                i0: p.i0, i1: p.i1, j0: p.j0, j1: p.j1,
                centre: rings[0] ? centroid(rings[0]) : [cellE(g, k), cellN(g, k)]
            });
        });
        state.sinkInfo = { count: state.polys.filter(p => p.kind === "sink").length, volume };
        renderPonds();
    }

    function centroid(r) {
        let a = 0, x = 0, y = 0;
        for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
            const f = r[j][0] * r[i][1] - r[i][0] * r[j][1];
            a += f; x += (r[j][0] + r[i][0]) * f; y += (r[j][1] + r[i][1]) * f;
        }
        return a ? [x / (3 * a), y / (3 * a)] : r[0];
    }

    const fmtNum = (v, d = 0) => v.toLocaleString("de-CH", { minimumFractionDigits: d, maximumFractionDigits: d });

    function renderPonds() {
        const box = el("hydro-ponds");
        if (!box) return;
        const ponds = state.polys.filter(p => p.kind === "sink");
        if (!ponds.length) { box.innerHTML = ""; return; }
        const { rain, coef } = scenario();
        let stored = 0, cap = 0, over = 0;
        const rows = ponds.map(p => {
            const sc = pondScenario(p);
            stored += sc.stored; cap += p.volume; over += sc.overflow;
            return `<tr><td>${p.name}</td><td>${fmtNum(p.volume, p.volume < 10 ? 1 : 0)}</td><td>${fmtNum(p.volume * 1000)}</td>` +
                `<td>${p.maxDepth.toFixed(2)}</td><td>${sc.rainToFill === Infinity ? "–" : fmtNum(sc.rainToFill)}</td><td>${fmtNum(sc.fillPct)}</td></tr>`;
        });
        box.innerHTML =
            `<div class="section-info">${ponds.length} pond${ponds.length === 1 ? "" : "s"}, capacity ${fmtNum(cap)} m³ (${fmtNum(cap * 1000)} l). ` +
            `At ${rain} mm rain and runoff coefficient ${coef}: ${fmtNum(stored)} m³ stored, ${fmtNum(over)} m³ overflow.</div>` +
            `<div class="hydro-table-wrap"><table class="hydro-table"><thead><tr><th>Pond</th><th>m³</th><th>litres</th><th>max m</th><th>fills at mm</th><th>% full</th></tr></thead>` +
            `<tbody>${rows.slice(0, 200).join("")}</tbody></table></div>` +
            (ponds.length > 200 ? `<div class="hint">${ponds.length - 200} more in the CSV.</div>` : "");
    }

    /*
     * Closed 3D solid of the water in a pond at `level`: flat water surface,
     * bottom on the terrain (corner heights averaged from the wet cells),
     * vertical walls along the shore. Vertices in LV95.
     */
    function pondSolid(p, level) {
        const g = state.grid, label = state.sinkLabel;
        const x0 = g.E0 - g.cell / 2, y0 = g.N0 - g.cell / 2;
        const i0 = p.i0, j0 = p.j0, W = p.i1 - p.i0 + 1, H = p.j1 - p.j0 + 1;
        const wet = (i, j) => {
            if (i < 0 || j < 0 || i >= W || j >= H) return false;
            const k = (j0 + j) * g.nx + i0 + i;
            return label[k] === p.lid && level - g.z[k] > 0.001;
        };
        const verts = [], tris = [];
        const topId = new Int32Array((W + 1) * (H + 1)).fill(-1), botId = new Int32Array((W + 1) * (H + 1)).fill(-1);
        const cornerZ = (a, b) => {
            let s = 0, n = 0;
            for (const [i, j] of [[a - 1, b - 1], [a, b - 1], [a - 1, b], [a, b]]) {
                if (wet(i, j)) { s += g.z[(j0 + j) * g.nx + i0 + i]; n++; }
            }
            return Math.min(level - 0.002, s / n);
        };
        const top = (a, b) => {
            const c = b * (W + 1) + a;
            if (topId[c] < 0) { topId[c] = verts.length / 3; verts.push(x0 + (i0 + a) * g.cell, y0 + (j0 + b) * g.cell, level); }
            return topId[c];
        };
        const bot = (a, b) => {
            const c = b * (W + 1) + a;
            if (botId[c] < 0) { botId[c] = verts.length / 3; verts.push(x0 + (i0 + a) * g.cell, y0 + (j0 + b) * g.cell, cornerZ(a, b)); }
            return botId[c];
        };
        for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) {
            if (!wet(i, j)) continue;
            tris.push(top(i, j), top(i + 1, j), top(i + 1, j + 1), top(i, j), top(i + 1, j + 1), top(i, j + 1));
            tris.push(bot(i, j), bot(i + 1, j + 1), bot(i + 1, j), bot(i, j), bot(i, j + 1), bot(i + 1, j + 1));
            // walls where the neighbour is dry: outward normals
            if (!wet(i, j - 1)) tris.push(bot(i, j), bot(i + 1, j), top(i + 1, j), bot(i, j), top(i + 1, j), top(i, j));
            if (!wet(i + 1, j)) tris.push(bot(i + 1, j), bot(i + 1, j + 1), top(i + 1, j + 1), bot(i + 1, j), top(i + 1, j + 1), top(i + 1, j));
            if (!wet(i, j + 1)) tris.push(bot(i + 1, j + 1), bot(i, j + 1), top(i, j + 1), bot(i + 1, j + 1), top(i, j + 1), top(i + 1, j + 1));
            if (!wet(i - 1, j)) tris.push(bot(i, j + 1), bot(i, j), top(i, j), bot(i, j + 1), top(i, j), top(i, j + 1));
        }
        return { verts, tris };
    }

    function pondLevelForExport(p) {
        return opt("hydro-pond-fill", "capacity") === "scenario" ? pondScenario(p).level : p.level;
    }


    function pondProps(p) {
        const sc = pondScenario(p), { rain, coef } = scenario();
        const r3 = v => Math.round(v * 1000) / 1000;
        return {
            kind: "pond", name: p.name,
            capacity_m3: r3(p.volume), capacity_l: Math.round(p.volume * 1000),
            area_m2: Math.round(p.area), max_depth_m: r3(p.maxDepth), spill_level_m: r3(p.level),
            upstream_m2: Math.round(p.upstream),
            rain_to_fill_mm: sc.rainToFill === Infinity ? null : Math.round(sc.rainToFill * 10) / 10,
            scenario_rain_mm: rain, scenario_runoff_coef: coef,
            scenario_inflow_m3: r3(sc.inflow), scenario_stored_m3: r3(sc.stored), scenario_overflow_m3: r3(sc.overflow),
            scenario_fill_pct: Math.round(sc.fillPct * 10) / 10, scenario_level_m: r3(sc.level),
            centre_e: r3(p.centre[0]), centre_n: r3(p.centre[1])
        };
    }

    function pondTip(p) {
        const sc = pondScenario(p), { rain } = scenario();
        return `${p.name}: ${fmtNum(p.volume, 1)} m³ (${fmtNum(p.volume * 1000)} l), max. ${p.maxDepth.toFixed(2)} m, ${fmtArea(p.area)}<br>` +
            `fills at ${sc.rainToFill === Infinity ? "–" : fmtNum(sc.rainToFill)} mm · at ${rain} mm: ${fmtNum(sc.fillPct)} % full`;
    }

    function pondOrigin() {
        const g = state.grid;
        return el("hydro-dxf-local")?.checked ? [Math.floor(g.area.minE / 100) * 100, Math.floor(g.area.minN / 100) * 100] : [0, 0];
    }

    function pondFileName(ext) {
        const o = pondOrigin(), fill = opt("hydro-pond-fill", "capacity");
        return `${baseName()}_ponds_${fill === "scenario" ? `rain${scenario().rain}mm` : "full"}_LV95${o[0] ? `_origin_${o[0]}_${o[1]}` : ""}.${ext}`;
    }

    function exportPondsCsv() {
        const ponds = state.polys.filter(p => p.kind === "sink");
        if (!ponds.length) { info("No ponds to export."); return; }
        const cols = Object.keys(pondProps(ponds[0])).filter(k => k !== "kind");
        const rows = [cols.join(";")];
        for (const p of ponds) { const pr = pondProps(p); rows.push(cols.map(c => pr[c] ?? "").join(";")); }
        download(pondFileName("csv"), "\ufeff" + rows.join("\r\n"), "text/csv");
    }

    /* All ponds in one OBJ, one named object per pond (Rhino, Blender, SketchUp). */
    function exportPondsObj() {
        const ponds = state.polys.filter(p => p.kind === "sink");
        if (!ponds.length) { info("No ponds to export."); return; }
        const [oE, oN] = pondOrigin();
        const out = [`# ponds (water volumes), LV95${oE ? `, origin ${oE} ${oN}` : ""}, metres`];
        let base = 1;
        for (const p of ponds) {
            const { verts, tris } = pondSolid(p, pondLevelForExport(p));
            if (!tris.length) continue;
            out.push(`o ${p.name}_${fmtNum(p.volume, 1).replace(/[’' ]/g, "")}m3`);
            for (let k = 0; k < verts.length; k += 3) out.push(`v ${(verts[k] - oE).toFixed(3)} ${(verts[k + 1] - oN).toFixed(3)} ${verts[k + 2].toFixed(3)}`);
            for (let k = 0; k < tris.length; k += 3) out.push(`f ${tris[k] + base} ${tris[k + 1] + base} ${tris[k + 2] + base}`);
            base += verts.length / 3;
        }
        download(pondFileName("obj"), out.join("\n") + "\n", "text/plain");
    }

    /* All ponds together in one binary STL (closed solids, metres). */
    function exportPondsStl() {
        const ponds = state.polys.filter(p => p.kind === "sink");
        if (!ponds.length) { info("No ponds to export."); return; }
        const [oE, oN] = pondOrigin();
        const solids = ponds.map(p => pondSolid(p, pondLevelForExport(p)));
        const count = solids.reduce((n, s) => n + s.tris.length / 3, 0);
        const buf = new ArrayBuffer(84 + count * 50), dv = new DataView(buf);
        const head = `ponds LV95${oE ? ` origin ${oE} ${oN}` : ""} m`;
        for (let i = 0; i < Math.min(80, head.length); i++) dv.setUint8(i, head.charCodeAt(i));
        dv.setUint32(80, count, true);
        let o = 84;
        for (const { verts: V, tris: T } of solids) {
            for (let k = 0; k < T.length; k += 3) {
                const P = [T[k], T[k + 1], T[k + 2]].map(v => [V[v * 3] - oE, V[v * 3 + 1] - oN, V[v * 3 + 2]]);
                const u = P[1].map((x, i) => x - P[0][i]), w = P[2].map((x, i) => x - P[0][i]);
                const nrm = [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]];
                const L = Math.hypot(...nrm) || 1;
                for (const x of nrm) { dv.setFloat32(o, x / L, true); o += 4; }
                for (const p of P) for (const x of p) { dv.setFloat32(o, x, true); o += 4; }
                o += 2;
            }
        }
        download(pondFileName("stl"), new Blob([buf]), "model/stl");
    }

    /* flat water surfaces of all ponds (3D view), at capacity or scenario level */
    function pondSurfaces(o) {
        const geos = [];
        for (const p of state.polys.filter(q => q.kind === "sink")) {
            const level = pondLevelForExport(p);
            const { verts, tris } = pondSolid(p, level);
            const keep = [];
            for (let k = 0; k < tris.length; k += 3) {
                if (verts[tris[k] * 3 + 2] === level && verts[tris[k + 1] * 3 + 2] === level && verts[tris[k + 2] * 3 + 2] === level) keep.push(tris[k], tris[k + 1], tris[k + 2]);
            }
            if (!keep.length) continue;
            const pos = new Float32Array(verts.length);
            for (let k = 0; k < verts.length; k += 3) { pos[k] = verts[k] - o[0]; pos[k + 1] = verts[k + 1] - o[1]; pos[k + 2] = verts[k + 2] + 0.02; }
            const geo = new THREE.BufferGeometry();
            (geo.setAttribute ? geo.setAttribute("position", new THREE.BufferAttribute(pos, 3)) : geo.addAttribute("position", new THREE.BufferAttribute(pos, 3)));
            (geo.setAttribute ? geo.setAttribute("uv", new THREE.BufferAttribute(new Float32Array(verts.length / 3 * 2), 2)) : 0);
            geo.setIndex(keep);
            geos.push(geo);
        }
        return geos;
    }

    function pathFrom(e, n) {
        const k = cellAt(e, n);
        if (k < 0) { info("That point is outside the analysed area."); return; }
        const pts = cellsToLine(CORE.tracePath(state.res, k));
        const length = lineLength(pts);
        state.lines.push({ kind: "path", pts, length });
        refresh();
        info(`Drop of water: ${Math.round(length)} m downhill until it ${pts.length && isEdge(pts[pts.length - 1]) ? "leaves the area" : "ends in a ponding area"}.`);
    }

    function isEdge([e, n]) {
        const g = state.grid;
        const m = g.cell * 1.5;
        return e < g.E0 + m || n < g.N0 + m || e > g.E0 + (g.nx - 1) * g.cell - m || n > g.N0 + (g.ny - 1) * g.cell - m;
    }

    function catchmentAt(e, n) {
        const k0 = cellAt(e, n);
        if (k0 < 0) { info("That point is outside the analysed area."); return; }
        // snap to the strongest flow within 5 m
        const g = state.grid, r = Math.max(1, Math.round(5 / g.cell));
        let k = k0, best = state.res.acc[k0];
        const i0 = k0 % g.nx, j0 = (k0 / g.nx) | 0;
        for (let dj = -r; dj <= r; dj++) for (let di = -r; di <= r; di++) {
            const i = i0 + di, j = j0 + dj;
            if (i < 0 || j < 0 || i >= g.nx || j >= g.ny || di * di + dj * dj > r * r) continue;
            const c = j * g.nx + i;
            if (state.res.acc[c] > best) { best = state.res.acc[c]; k = c; }
        }
        const { mask, cells } = CORE.catchment(state.res, k);
        const rings = cornerRings(CORE.rings(mask, g.nx, g.ny));
        const area = cells * g.cell * g.cell;
        const touches = rings.some(ring => ring.some(isEdge));
        state.polys.push({ kind: "catchment", rings, area, outlet: [cellE(g, k), cellN(g, k)] });
        refresh();
        info(`Catchment: ${area >= 1e4 ? (area / 1e4).toFixed(2) + " ha" : Math.round(area) + " m²"}` +
            (touches ? " – reaches the edge of the area, so it is probably larger: analyse a bigger area." : "."));
    }

    function stopPick() {
        if (!state.pick) return;
        map?.off("click", state.pick.onMap);
        const dom = viewer?.renderer?.domElement;
        dom?.removeEventListener("pointerdown", state.pick.onDown);
        dom?.removeEventListener("pointerup", state.pick.onUp);
        if (map) map.getContainer().style.cursor = "";
        if (dom) dom.style.cursor = "";
        state.pick = null;
    }

    /* Point for a drop path or catchment: a click on the map or in the 3D view. */
    function startPick(kind) {
        if (!state.res) { info("Run the analysis first."); return; }
        stopPick();
        const run = (e, n) => { stopPick(); kind === "path" ? pathFrom(e, n) : catchmentAt(e, n); };
        const pick = {};
        pick.onMap = event => {
            const [e, n] = proj4("EPSG:4326", "EPSG:2056", [event.latlng.lng, event.latlng.lat]);
            run(e, n);
        };
        // 3D: a click, not the end of a drag (orbiting)
        pick.onDown = event => { pick.down = [event.clientX, event.clientY]; };
        pick.onUp = event => {
            if (!pick.down || Math.hypot(event.clientX - pick.down[0], event.clientY - pick.down[1]) > 5) return;
            const p = pick3d(event);
            if (p) run(p[0], p[1]);
        };
        state.pick = pick;
        if (map) { map.on("click", pick.onMap); map.getContainer().style.cursor = "crosshair"; }
        const dom = viewer?.renderer?.domElement;
        if (dom) {
            dom.addEventListener("pointerdown", pick.onDown);
            dom.addEventListener("pointerup", pick.onUp);
            dom.style.cursor = "crosshair";
        }
        info(kind === "path"
            ? "Click where the drop of water starts – in the 3D view or on the map."
            : "Click the point the catchment drains to – in the 3D view or on the map (snaps to the nearest flow line).");
    }

    /* ============================================================
       MAP COLOURING
       ============================================================ */

    const RAMPS = {
        acc: [[0, [190, 230, 255]], [0.5, [60, 150, 230]], [1, [8, 40, 140]]],
        depth: [[0, [170, 220, 255]], [0.5, [40, 110, 210]], [1, [10, 25, 110]]],
        twi: [[0, [190, 150, 90]], [0.5, [150, 200, 120]], [1, [30, 90, 200]]],
        slope: [[0, [70, 170, 90]], [0.4, [250, 220, 80]], [1, [200, 40, 40]]]
    };

    function ramp(name, t) {
        const R = RAMPS[name];
        t = Math.max(0, Math.min(1, t));
        for (let k = 1; k < R.length; k++) {
            if (t <= R[k][0]) {
                const [t0, c0] = R[k - 1], [t1, c1] = R[k], f = (t - t0) / (t1 - t0);
                return [0, 1, 2].map(i => Math.round(c0[i] + (c1[i] - c0[i]) * f));
            }
        }
        return R[R.length - 1][1];
    }

    /*
     * RGBA per cell for the chosen map, rows top (north) to bottom.
     * Returns { rgba, legend, value(k) } or null.
     */
    function overlayPixels(kind) {
        const g = state.grid, r = state.res;
        if (!g || !r || kind === "none" || kind === "bafu") return null;
        const N = g.nx * g.ny, rgba = new Uint8ClampedArray(N * 4);
        let value, colour, legend;
        if (kind === "acc") {
            const lo = Math.log10(Math.max(50, g.cell * g.cell * 10)), hi = Math.log10(Math.max(...[1e4, maxOf(r.accM)]));
            value = k => r.accM[k];
            colour = v => (v < 10 ** lo ? null : [...ramp("acc", (Math.log10(v) - lo) / (hi - lo)), 210]);
            legend = `Flow accumulation (MFD): upstream area from ${Math.round(10 ** lo)} m² (light) to ${fmtArea(10 ** hi)} (dark).`;
        } else if (kind === "depth") {
            value = k => r.depth[k];
            colour = v => (v < 0.05 ? null : [...ramp("depth", v / 1.0), 220]);
            legend = "Ponding depth in depressions: 5 cm (light) to ≥ 1 m (dark).";
        } else if (kind === "twi") {
            value = k => r.twi[k];
            colour = v => (v === v ? [...ramp("twi", (v - 2) / 12), 170] : null);
            legend = "Topographic wetness index ln(a / tan β): dry (brown) to wet (blue).";
        } else if (kind === "slope") {
            value = k => r.slope[k];
            colour = v => (v === v ? [...ramp("slope", v / 45), 160] : null);
            legend = "Slope: 0° (green) – 18° (yellow) – ≥ 45° (red).";
        }
        for (let j = 0; j < g.ny; j++) {
            for (let i = 0; i < g.nx; i++) {
                const k = j * g.nx + i, o = ((g.ny - 1 - j) * g.nx + i) * 4;
                if (g.building[k]) continue;
                const c = colour(value(k));
                if (c) { rgba[o] = c[0]; rgba[o + 1] = c[1]; rgba[o + 2] = c[2]; rgba[o + 3] = c[3]; }
            }
        }
        return { rgba, legend, value };
    }

    function maxOf(a) { let m = -Infinity; for (const v of a) if (v > m) m = v; return m; }
    function fmtArea(a) { return a >= 1e6 ? `${(a / 1e6).toFixed(1)} km²` : a >= 1e4 ? `${(a / 1e4).toFixed(1)} ha` : `${Math.round(a)} m²`; }

    function gridCanvas(px) {
        const g = state.grid;
        const c = document.createElement("canvas");
        c.width = g.nx; c.height = g.ny;
        c.getContext("2d").putImageData(new ImageData(px.rgba, g.nx, g.ny), 0, 0);
        return c;
    }

    /* LV95 grid canvas -> Web-Mercator image for Leaflet (reprojected). */
    function mercatorOverlay(src) {
        const g = state.grid;
        const x0 = g.E0 - g.cell / 2, y0 = g.N0 - g.cell / 2, W = g.nx * g.cell, H = g.ny * g.cell;
        const corners = [[x0, y0], [x0 + W, y0], [x0 + W, y0 + H], [x0, y0 + H]].map(p => proj4("EPSG:2056", "EPSG:4326", p));
        const south = Math.min(...corners.map(c => c[1])), north = Math.max(...corners.map(c => c[1]));
        const west = Math.min(...corners.map(c => c[0])), east = Math.max(...corners.map(c => c[0]));

        // Web-Mercator image: height / width = mercator y span / longitude span
        const mercY = la => Math.log(Math.tan(Math.PI / 4 + la * Math.PI / 360));
        const yN = mercY(north), yS = mercY(south);
        const outW = Math.min(1600, g.nx);
        const outH = Math.round(outW * (yN - yS) / ((east - west) * Math.PI / 180));
        const out = document.createElement("canvas");
        out.width = outW; out.height = Math.max(1, Math.min(3200, outH));
        const sctx = src.getContext("2d").getImageData(0, 0, src.width, src.height).data;
        const dst = out.getContext("2d").createImageData(out.width, out.height);

        // projection on a coarse lattice, bilinear in between
        const S = 32, lw = Math.ceil(out.width / S) + 1, lh = Math.ceil(out.height / S) + 1;
        const lat = new Float64Array(lw * lh * 2);
        for (let b = 0; b < lh; b++) for (let a = 0; a < lw; a++) {
            const px = Math.min(out.width, a * S), py = Math.min(out.height, b * S);
            const lon = west + (east - west) * px / out.width;
            const my = yN - (yN - yS) * py / out.height;
            const la = (2 * Math.atan(Math.exp(my)) - Math.PI / 2) * 180 / Math.PI;
            const [e, n] = proj4("EPSG:4326", "EPSG:2056", [lon, la]);
            lat[(b * lw + a) * 2] = e; lat[(b * lw + a) * 2 + 1] = n;
        }
        for (let py = 0; py < out.height; py++) {
            const b = Math.min(lh - 2, Math.floor(py / S)), fy = (py - b * S) / S;
            for (let px = 0; px < out.width; px++) {
                const a = Math.min(lw - 2, Math.floor(px / S)), fx = (px - a * S) / S;
                const q = (bb, aa, c) => lat[((b + bb) * lw + a + aa) * 2 + c];
                const e = (q(0, 0, 0) * (1 - fx) + q(0, 1, 0) * fx) * (1 - fy) + (q(1, 0, 0) * (1 - fx) + q(1, 1, 0) * fx) * fy;
                const n = (q(0, 0, 1) * (1 - fx) + q(0, 1, 1) * fx) * (1 - fy) + (q(1, 0, 1) * (1 - fx) + q(1, 1, 1) * fx) * fy;
                const i = Math.floor((e - x0) / W * src.width), j = Math.floor((y0 + H - n) / H * src.height);
                if (i < 0 || j < 0 || i >= src.width || j >= src.height) continue;
                const s = (j * src.width + i) * 4, d = (py * out.width + px) * 4;
                dst.data[d] = sctx[s]; dst.data[d + 1] = sctx[s + 1]; dst.data[d + 2] = sctx[s + 2]; dst.data[d + 3] = sctx[s + 3];
            }
        }
        out.getContext("2d").putImageData(dst, 0, 0);
        return { canvas: out, bounds: [[south, west], [north, east]] };
    }

    /*
     * BAFU map for the analysis area as an image in LV95. Requested in 1 km
     * pieces at ~1 m per pixel (the map is made for 1:12'500; the service may
     * return nothing for very coarse requests), then put together at up to
     * 4096 px. Reports when the service sends only empty images (no mapped
     * hazard here, or canton Lucerne, which publishes its own map).
     */
    async function bafuImage() {
        const g = state.grid;
        if (state.bafuImage) return state.bafuImage;
        const x0 = g.E0 - g.cell / 2, y0 = g.N0 - g.cell / 2, W = g.nx * g.cell, H = g.ny * g.cell;
        const scale = Math.min(1, 4096 / Math.max(W, H));          // px per metre in the result
        const out = document.createElement("canvas");
        out.width = Math.max(1, Math.round(W * scale)); out.height = Math.max(1, Math.round(H * scale));
        const ctx = out.getContext("2d");

        const T = 1024, pieces = [];
        for (let y = y0; y < y0 + H; y += T) for (let x = x0; x < x0 + W; x += T) pieces.push([x, y, Math.min(T, x0 + W - x), Math.min(T, y0 + H - y)]);

        let failed = 0, filled = 0, next = 0, done = 0;
        const load = ([x, y, w, h]) => new Promise(resolve => {
            const url = new URL(WMS_URL);
            Object.entries({
                SERVICE: "WMS", VERSION: "1.3.0", REQUEST: "GetMap", LAYERS: BAFU_LAYER, STYLES: "",
                CRS: "EPSG:2056", BBOX: [x, y, x + w, y + h].map(v => v.toFixed(2)).join(","),
                WIDTH: String(Math.round(w)), HEIGHT: String(Math.round(h)), FORMAT: "image/png", TRANSPARENT: "true"
            }).forEach(([k, v]) => url.searchParams.set(k, v));
            const img = new Image();
            img.crossOrigin = "anonymous";
            img.onload = () => {
                const dx = (x - x0) * scale, dy = (y0 + H - (y + h)) * scale;
                ctx.drawImage(img, dx, dy, w * scale, h * scale);
                resolve();
            };
            img.onerror = () => { failed++; resolve(); };
            img.src = url.toString();
        });
        const worker = async () => {
            while (next < pieces.length) {
                await load(pieces[next++]);
                status(`Loading BAFU map ${++done}/${pieces.length}…`);
            }
        };
        await Promise.all(Array.from({ length: Math.min(6, pieces.length) }, worker));

        if (failed === pieces.length) throw new Error("The BAFU map could not be loaded from wms.geo.admin.ch (network or browser blocked the request).");
        try {
            const d = ctx.getImageData(0, 0, out.width, out.height).data;
            for (let k = 3; k < d.length; k += 16) if (d[k] > 0) { filled++; break; }
        } catch (error) {
            throw new Error("The BAFU map loaded, but the browser does not allow using it in 3D (CORS).");
        }
        if (!filled) {
            info("The BAFU map has no surface-runoff areas here: either none are mapped, or the area is in canton Lucerne, " +
                "which publishes its own map (geo.lu.ch/map/oberflaechenabfluss).");
        }
        state.bafuImage = out;
        return out;
    }

    /* ============================================================
       DISPLAY: map
       ============================================================ */

    const ORDER_COLOURS = ["#9ecae1", "#6baed6", "#3182bd", "#08519c", "#08306b", "#041f4a"];

    function lv95ToLatLng([e, n]) { const [lon, lat] = proj4("EPSG:2056", "EPSG:4326", [e, n]); return [lat, lon]; }

    function drawMap() {
        if (!map || typeof L === "undefined") return;
        if (!state.mapLayer) state.mapLayer = L.layerGroup().addTo(map);
        state.mapLayer.clearLayers();
        if (state.overlayLayer) { map.removeLayer(state.overlayLayer); state.overlayLayer = null; }

        // official BAFU map as WMS tiles (independent of the analysis)
        const kind = opt("hydro-overlay", "acc");
        const showMap = !!el("hydro-show-map")?.checked;
        if (kind === "bafu" && showMap) {
            if (!state.bafuLayer) {
                state.bafuLayer = L.tileLayer.wms(WMS_URL, {
                    layers: BAFU_LAYER, format: "image/png", transparent: true, version: "1.3.0", opacity: 0.75,
                    attribution: "Gefährdungskarte Oberflächenabfluss © BAFU"
                });
            }
            state.bafuLayer.addTo(map);
            legend("BAFU Gefährdungskarte Oberflächenabfluss: flow depth classes for rare events (> 100 years).");
        } else if (state.bafuLayer) {
            map.removeLayer(state.bafuLayer);
        }

        if (!state.grid || !showMap) return;

        const px = overlayPixels(kind);
        if (px) {
            const o = mercatorOverlay(gridCanvas(px));
            state.overlayLayer = L.imageOverlay(o.canvas.toDataURL("image/png"), o.bounds, { opacity: 0.85, interactive: false }).addTo(map);
            legend(px.legend);
        } else if (kind === "none") {
            legend("");
        }

        for (const l of state.lines) {
            const latlngs = l.pts.map(lv95ToLatLng);
            if (l.kind === "flow") {
                L.polyline(latlngs, { color: ORDER_COLOURS[Math.min(l.order - 1, 5)], weight: 1 + l.order * 0.8, opacity: 0.95 })
                    .bindTooltip(`Flow line, order ${l.order}, upstream ${fmtArea(l.area)}`, { sticky: true })
                    .addTo(state.mapLayer);
            } else {
                L.polyline(latlngs, { color: "#e63946", weight: 3, dashArray: "6 4" })
                    .bindTooltip(`Drop of water: ${Math.round(l.length)} m`, { sticky: true }).addTo(state.mapLayer);
            }
        }
        for (const p of state.polys) {
            const latlngs = p.rings.map(r => r.map(lv95ToLatLng));
            if (p.kind === "catchment") {
                L.polygon(latlngs, { color: "#7b2cbf", weight: 2, fillOpacity: 0.08 })
                    .bindTooltip(`Catchment ${fmtArea(p.area)}`, { sticky: true }).addTo(state.mapLayer);
            } else {
                L.polygon(latlngs, { color: "#1d3557", weight: 1, fillOpacity: 0.0 })
                    .bindTooltip(pondTip(p), { sticky: true })
                    .addTo(state.mapLayer);
            }
        }
    }

    function legend(text) { if (el("hydro-legend")) el("hydro-legend").textContent = text; }

    /* ============================================================
       DISPLAY: 3D viewer
       ============================================================
       The maps are drawn on an invisible carrier mesh on the terrain
       (transparent wherever the map has no colour); flow lines, paths and
       outlines are draped ribbons. Potree draws every point as a square
       facing the camera, so near the ground those squares cover anything
       lying on the terrain: the shader therefore pulls the water layers a
       little towards the camera (more with distance). Ground points no
       longer hide them, buildings and trees still do. "Always on top"
       switches the depth test off.
    */

    /*
     * Depth offset = what a point square in front can cover: world size of
     * one pixel at that distance x point size (px) / sin(viewing elevation).
     * Vertices move along the view ray, so they stay on the same pixel.
     */
    const VERT = `
        uniform float uBias;
        uniform float uPxPerUnit;      // perspective: pixel size per metre of distance
        uniform float uPxConst;        // orthographic: pixel size in metres
        uniform float uPointPx;
        varying vec2 vUv;
        void main() {
            vUv = uv;
            vec4 mv = modelViewMatrix * vec4(position, 1.0);
            float d = length(mv.xyz);
            vec3 up = normalize((viewMatrix * vec4(0.0, 0.0, 1.0, 0.0)).xyz);
            float sinElev = max(abs(dot(normalize(-mv.xyz), up)), 0.12);
            float px = uPxConst + uPxPerUnit * d;
            float b = min(0.6 * d, uBias + px * uPointPx / sinElev);
            mv.xyz *= (d - b) / max(d, 1e-6);
            gl_Position = projectionMatrix * mv;
        }`;

    /* per frame: pixel size from the camera and the viewport */
    function updateBias(renderer, scene, camera) {
        const u = this.material?.uniforms;
        if (!u) return;
        const h = renderer?.domElement?.clientHeight || renderer?.domElement?.height || 800;
        if (camera.isOrthographicCamera) {
            u.uPxPerUnit.value = 0;
            u.uPxConst.value = (camera.top - camera.bottom) / (camera.zoom || 1) / h;
        } else {
            u.uPxPerUnit.value = 2 * Math.tan((camera.fov || 50) * Math.PI / 360) / (camera.zoom || 1) / h;
            u.uPxConst.value = 0;
        }
        let size = 6;
        try {
            const m = currentPointCloud?.material;
            if (m?.size) size = Math.max(3, Math.min(20, m.size * (m.pointSizeType === 0 ? 1 : 3)));
        } catch (error) { /* default */ }
        u.uPointPx.value = size + 2;
    }

    const FRAG = `
        uniform sampler2D uMap;
        uniform float uUseMap;
        uniform vec3 uColor;
        uniform float uOpacity;
        varying vec2 vUv;
        void main() {
            vec4 c = uUseMap > 0.5 ? texture2D(uMap, vUv) : vec4(uColor, 1.0);
            if (c.a * uOpacity < 0.02) discard;
            gl_FragColor = vec4(c.rgb, c.a * uOpacity);
        }`;

    function layerMaterial({ map = null, colour = "#ffffff", opacity = 1, extraBias = 0 }) {
        const mode = opt("hydro-3d-mode", "terrain");
        return new THREE.ShaderMaterial({
            uniforms: {
                uMap: { value: map },
                uUseMap: { value: map ? 1 : 0 },
                uColor: { value: new THREE.Color(colour) },
                uOpacity: { value: opacity },
                uBias: { value: 0.3 + extraBias },
                uPxPerUnit: { value: 0 },
                uPxConst: { value: 0 },
                uPointPx: { value: 8 }
            },
            vertexShader: VERT,
            fragmentShader: FRAG,
            transparent: true,
            depthWrite: false,
            depthTest: mode !== "top",
            side: THREE.DoubleSide
        });
    }

    function worldOffset(extent) {
        try {
            const box = currentPointCloud?.boundingBox?.clone();
            if (!box) return [0, 0];
            if (currentPointCloud.matrixWorld && !currentPointCloud.isLaz) box.applyMatrix4(currentPointCloud.matrixWorld);
            const dx = box.min.x - extent.minE, dy = box.min.y - extent.minN;
            if (Math.abs(dx) > 100000 || Math.abs(dy) > 100000) return [dx, dy];
        } catch (error) { /* keep LV95 */ }
        return [0, 0];
    }

    function sceneOffset() {
        const extent = currentTile && typeof swissTileExtentLV95 === "function" ? swissTileExtentLV95(0) : state.grid.area;
        return worldOffset(extent);
    }

    function terrainAt(e, n) {
        const g = state.grid;
        const fi = (e - g.E0) / g.cell, fj = (n - g.N0) / g.cell;
        const i = Math.max(0, Math.min(g.nx - 2, Math.floor(fi))), j = Math.max(0, Math.min(g.ny - 2, Math.floor(fj)));
        const tx = Math.max(0, Math.min(1, fi - i)), ty = Math.max(0, Math.min(1, fj - j));
        const T = g.terrain, k = j * g.nx + i;
        const v = (T[k] * (1 - tx) + T[k + 1] * tx) * (1 - ty) + (T[k + g.nx] * (1 - tx) + T[k + g.nx + 1] * tx) * ty;
        return v === v ? v : T[k];
    }

    function clear3d() {
        if (!state.group3d) return;
        state.group3d.parent?.remove(state.group3d);
        state.group3d.traverse(o => { o.geometry?.dispose?.(); o.material?.uniforms?.uMap?.value?.dispose?.(); o.material?.dispose?.(); });
        state.group3d = null;
        state.carrier = null;
        window.ATMO?.invalidate?.();
        viewer?.dispatchEvent?.({ type: "hydro.changed" });
    }

    const setAttr = (geo, name, attr) => (geo.setAttribute ? geo.setAttribute(name, attr) : geo.addAttribute(name, attr));

    /*
     * Ribbon along a polyline, draped on the terrain (local coordinates
     * relative to `o`). width in metres; closed rings wrap around.
     */
    function ribbon(pts, width, o, lift, closed = false) {
        const P = closed ? [...pts, pts[0]] : pts;
        const n = P.length;
        if (n < 2) return null;
        const pos = new Float32Array(n * 2 * 3), uv = new Float32Array(n * 2 * 2), index = [];
        for (let k = 0; k < n; k++) {
            const a = P[Math.max(0, k - 1)], b = P[Math.min(n - 1, k + 1)];
            let tx = b[0] - a[0], ty = b[1] - a[1];
            const L = Math.hypot(tx, ty) || 1;
            tx /= L; ty /= L;
            const nx = -ty * width / 2, ny = tx * width / 2;
            for (let s = 0; s < 2; s++) {
                const e = P[k][0] + (s ? -nx : nx), m = P[k][1] + (s ? -ny : ny);
                pos.set([e - o[0], m - o[1], terrainAt(e, m) + lift], (k * 2 + s) * 3);
            }
            if (k + 1 < n) {
                const v = k * 2;
                index.push(v, v + 1, v + 3, v, v + 3, v + 2);
            }
        }
        const geo = new THREE.BufferGeometry();
        setAttr(geo, "position", new THREE.BufferAttribute(pos, 3));
        setAttr(geo, "uv", new THREE.BufferAttribute(uv, 2));
        geo.setIndex(index);
        return geo;
    }

    function mergeGeometries(list) {
        let nv = 0, ni = 0;
        for (const g of list) { nv += g.attributes.position.count; ni += g.index.count; }
        const pos = new Float32Array(nv * 3), uv = new Float32Array(nv * 2), idx = new Uint32Array(ni);
        let ov = 0, oi = 0;
        for (const g of list) {
            pos.set(g.attributes.position.array, ov * 3);
            const I = g.index.array;
            for (let k = 0; k < I.length; k++) idx[oi + k] = I[k] + ov;
            ov += g.attributes.position.count; oi += I.length;
            g.dispose();
        }
        const geo = new THREE.BufferGeometry();
        setAttr(geo, "position", new THREE.BufferAttribute(pos, 3));
        setAttr(geo, "uv", new THREE.BufferAttribute(uv, 2));
        geo.setIndex(new THREE.BufferAttribute(idx, 1));
        return geo;
    }

    let drawSerial = 0;

    /*
     * The water layers live in their own scene, drawn right after Potree has
     * drawn and composited the point cloud ("render.pass.scene" without a
     * render target): the depth buffer then holds the points, so the layers
     * blend over the point colours and are hidden by buildings and trees.
     * (Objects in viewer.scene.scene are drawn before the points and would be
     * painted over by them.)
     */
    /*
     * Shared with design.js: scenes drawn right after Potree's point pass
     * ("render.pass.scene" without a render target), in `order`.
     */
    function hookRender() {
        if (state.hooked || typeof viewer === "undefined" || !viewer?.addEventListener) return;
        state.scene3d = new THREE.Scene();
        swissOverlayScene(state.scene3d, 20);
        state.hooked = true;
    }

    async function draw3d() {
        const serial = ++drawSerial;
        clear3d();
        if (!state.grid || opt("hydro-3d-mode", "terrain") === "off") return;
        if (typeof viewer === "undefined" || !viewer?.scene?.scene || typeof THREE === "undefined") return;
        hookRender();

        const g = state.grid;
        const [dx, dy] = sceneOffset();
        const x0 = g.E0 - g.cell / 2, y0 = g.N0 - g.cell / 2, W = g.nx * g.cell, H = g.ny * g.cell;
        const o = [x0, y0];                                  // local origin: no float32 jitter
        const group = new THREE.Group();
        group.name = "swiss-hydro";
        group.position.set(x0 + dx, y0 + dy, 0);

        // the map texture
        const kind = opt("hydro-overlay", "acc");
        let canvas = null;
        if (kind === "bafu") {
            try { canvas = await bafuImage(); } catch (error) { info(error.message); }
            if (serial !== drawSerial) return;
        } else {
            const px = overlayPixels(kind);
            if (px) canvas = gridCanvas(px);
        }

        // carrier mesh on the terrain (also the target for clicks in 3D)
        const step = Math.max(1, Math.ceil(Math.max(g.nx, g.ny) / 500));
        const cx = Math.ceil(g.nx / step), cy = Math.ceil(g.ny / step);
        const pos = new Float32Array((cx + 1) * (cy + 1) * 3), uv = new Float32Array((cx + 1) * (cy + 1) * 2);
        for (let b = 0; b <= cy; b++) for (let a = 0; a <= cx; a++) {
            const e = x0 + Math.min(W, a * step * g.cell), n = y0 + Math.min(H, b * step * g.cell);
            const v = b * (cx + 1) + a;
            pos.set([e - x0, n - y0, terrainAt(e, n) + 0.05], v * 3);
            uv.set([(e - x0) / W, (n - y0) / H], v * 2);
        }
        const index = new Uint32Array(cx * cy * 6);
        let q = 0;
        for (let b = 0; b < cy; b++) for (let a = 0; a < cx; a++) {
            const v = b * (cx + 1) + a;
            index.set([v, v + 1, v + cx + 2, v, v + cx + 2, v + cx + 1], q); q += 6;
        }
        const geo = new THREE.BufferGeometry();
        setAttr(geo, "position", new THREE.BufferAttribute(pos, 3));
        setAttr(geo, "uv", new THREE.BufferAttribute(uv, 2));
        geo.setIndex(new THREE.BufferAttribute(index, 1));
        geo.computeBoundingSphere();

        let tex = null;
        if (canvas) {
            tex = new THREE.CanvasTexture(canvas);
            tex.magFilter = THREE.NearestFilter;
            tex.minFilter = THREE.LinearFilter;
            tex.generateMipmaps = false;
        }
        const carrier = new THREE.Mesh(geo, layerMaterial({ map: tex, opacity: tex ? Number(opt("hydro-3d-opacity", 0.8)) : 0 }));
        carrier.renderOrder = 20;
        group.add(carrier);
        state.carrier = carrier;

        // ribbons: width grows with the flow (and never thinner than ~1.5 cells)
        const minW = g.cell * 1.5;
        const add = (geos, colour, extraBias, order, opacity = order === 24 ? 0.55 : 0.95) => {
            const list = geos.filter(Boolean);
            if (!list.length) return;
            const mesh = new THREE.Mesh(mergeGeometries(list), layerMaterial({ colour, opacity, extraBias }));
            mesh.renderOrder = order;
            group.add(mesh);
        };
        for (let ord = 1; ord <= 6; ord++) {
            const w = Math.max(minW, [0.8, 1.4, 2.2, 3.2, 4.4, 6][ord - 1]);
            add(state.lines.filter(l => l.kind === "flow" && Math.min(l.order, 6) === ord).map(l => ribbon(l.pts, w, o, 0.1)),
                ORDER_COLOURS[ord - 1], 0.15 + ord * 0.02, 30 + ord);
        }
        add(pondSurfaces(o), "#2b7bd6", 0.2, 24);
        add(state.polys.filter(p => p.kind === "sink").flatMap(p => p.rings.map(r => ribbon(r, Math.max(minW, 0.8), o, 0.1, true))), "#1d3557", 0.25, 25);
        add(state.polys.filter(p => p.kind === "catchment").flatMap(p => p.rings.map(r => ribbon(r, Math.max(minW, 1.5), o, 0.1, true))), "#7b2cbf", 0.45, 40);
        add(state.lines.filter(l => l.kind === "path").map(l => ribbon(l.pts, Math.max(minW, 1.6), o, 0.1)), "#e63946", 0.5, 41);

        if (serial !== drawSerial) { group.traverse(x => { x.geometry?.dispose?.(); x.material?.dispose?.(); }); return; }
        group.traverse(m => { if (m.isMesh) m.onBeforeRender = updateBias; });
        state.group3d = group;
        state.offset = [dx, dy];
        (state.scene3d || viewer.scene.scene).add(group);
        window.ATMO?.invalidate?.();
    }

    /* Click in the 3D view -> LV95 (carrier mesh first, else the point cloud). */
    function pick3d(event) {
        const dom = viewer?.renderer?.domElement;
        if (!dom) return null;
        const rect = dom.getBoundingClientRect();
        const mouse = { x: event.clientX - rect.left, y: event.clientY - rect.top };
        const camera = viewer.scene.getActiveCamera();
        const [dx, dy] = state.offset || sceneOffset();

        if (state.carrier) {
            const ray = new THREE.Raycaster();
            ray.setFromCamera(new THREE.Vector2(mouse.x / rect.width * 2 - 1, -(mouse.y / rect.height) * 2 + 1), camera);
            const hit = ray.intersectObject(state.carrier)[0];
            if (hit) return [hit.point.x - dx, hit.point.y - dy];
        }
        try {
            const I = Potree.Utils.getMousePointCloudIntersection(mouse, camera, viewer, viewer.scene.pointclouds);
            if (I?.location) return [I.location.x - dx, I.location.y - dy];
        } catch (error) { /* no point cloud */ }
        return null;
    }

    function refresh() {
        const kind = opt("hydro-overlay", "acc");
        legend(kind === "bafu"
            ? "BAFU Gefährdungskarte Oberflächenabfluss: flow depth classes for rare events (> 100 years). On the small map it appears only when zoomed in (about 1:25'000 and closer)."
            : (overlayPixels(kind)?.legend || ""));
        drawMap();
        draw3d();
        updateButtons();
    }

    /* ============================================================
       EXPORT
       ============================================================ */

    function download(name, data, type) {
        const blob = data instanceof Blob ? data : new Blob([data], { type });
        const a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = name;
        document.body.appendChild(a);
        a.click();
        setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
        window.usageCounter?.hit("downloads");
    }

    function baseName() {
        const g = state.grid;
        return `water_${Math.round(g.area.minE)}_${Math.round(g.area.minN)}`;
    }

    const DXF_LAYERS = {
        flow: o => [`WASSER_FLIESSWEG_O${Math.min(o, 6)}`, [151, 141, 5, 5, 176, 178][Math.min(o, 6) - 1]],
        path: () => ["WASSER_TROPFENPFAD", 1],
        catchment: () => ["WASSER_EINZUGSGEBIET", 6],
        sink: () => ["WASSER_SENKE", 170]
    };

    /*
     * DXF R12: polylines per layer; 3D: vertices on the bare terrain
     * (densified to the grid cell). origin [E, N] is subtracted.
     */
    function buildDxf(items, { drape, origin = [0, 0], texts = [], faces = [] }) {
        const [oE, oN] = origin;
        const f = v => v.toFixed(3);
        const out = [];
        const g = (c, v) => out.push(String(c), String(v));
        const layers = new Map();
        for (const it of [...items, ...texts, ...faces]) layers.set(it.layer, it.aci);

        g(0, "SECTION"); g(2, "HEADER"); g(9, "$ACADVER"); g(1, "AC1009"); g(9, "$INSUNITS"); g(70, 6); g(0, "ENDSEC");
        g(0, "SECTION"); g(2, "TABLES"); g(0, "TABLE"); g(2, "LAYER"); g(70, layers.size);
        for (const [name, aci] of layers) { g(0, "LAYER"); g(2, name); g(70, 0); g(62, aci); g(6, "CONTINUOUS"); }
        g(0, "ENDTAB"); g(0, "ENDSEC");
        g(0, "SECTION"); g(2, "ENTITIES");

        const step = state.grid.cell;
        for (const it of items) {
            let pts = it.pts;
            if (drape) {
                const dense = [];
                const n = it.closed ? pts.length : pts.length - 1;
                for (let k = 0; k < n; k++) {
                    const a = pts[k], b = pts[(k + 1) % pts.length];
                    const m = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / step));
                    for (let s = 0; s < m; s++) dense.push([a[0] + (b[0] - a[0]) * s / m, a[1] + (b[1] - a[1]) * s / m]);
                }
                if (!it.closed) dense.push(pts[pts.length - 1]);
                pts = dense;
            }
            g(0, "POLYLINE"); g(8, it.layer); g(66, 1); g(10, 0); g(20, 0); g(30, 0);
            g(70, (it.closed ? 1 : 0) + (drape ? 8 : 0));
            for (const [e, n] of pts) {
                g(0, "VERTEX"); g(8, it.layer);
                g(10, f(e - oE)); g(20, f(n - oN)); g(30, f(drape ? terrainAt(e, n) : 0));
                if (drape) g(70, 32);
            }
            g(0, "SEQEND"); g(8, it.layer);
        }
        for (const t of texts) {
            const z = drape ? t.z : 0;
            g(0, "TEXT"); g(8, t.layer); g(10, f(t.e - oE)); g(20, f(t.n - oN)); g(30, f(z));
            g(40, t.h.toFixed(2)); g(1, t.text); g(72, 1); g(73, 2);
            g(11, f(t.e - oE)); g(21, f(t.n - oN)); g(31, f(z));
        }
        // closed pond volumes as 3D faces (Rhino / AutoCAD: one mesh per layer object)
        for (const fc of faces) {
            const V = fc.verts, T = fc.tris;
            for (let k = 0; k < T.length; k += 3) {
                g(0, "3DFACE"); g(8, fc.layer);
                const pts = [T[k], T[k + 1], T[k + 2], T[k + 2]];
                pts.forEach((v, q) => { g(10 + q, f(V[v * 3] - oE)); g(20 + q, f(V[v * 3 + 1] - oN)); g(30 + q, f(V[v * 3 + 2])); });
            }
        }
        g(0, "ENDSEC"); g(0, "EOF");
        return out.join("\r\n") + "\r\n";
    }

    function exportItems() {
        const items = [];
        for (const l of state.lines) {
            const [layer, aci] = DXF_LAYERS[l.kind](l.order);
            items.push({ layer, aci, pts: l.pts, closed: false });
        }
        for (const p of state.polys) {
            const [layer, aci] = DXF_LAYERS[p.kind]();
            for (const r of p.rings) items.push({ layer, aci, pts: r, closed: true });
        }
        return items;
    }

    function exportDxf() {
        const drape = el("hydro-dxf-3d")?.checked;
        const local = el("hydro-dxf-local")?.checked;
        const g = state.grid;
        const origin = local ? [Math.floor(g.area.minE / 100) * 100, Math.floor(g.area.minN / 100) * 100] : [0, 0];
        const name = `${baseName()}_LV95${drape ? "_3D" : ""}${local ? `_origin_${origin[0]}_${origin[1]}` : ""}.dxf`;
        const ponds = state.polys.filter(p => p.kind === "sink");
        const h = Math.max(0.5, g.cell * 1.5);
        const texts = ponds.map(p => ({
            layer: "WASSER_SENKE_TEXT", aci: 7, e: p.centre[0], n: p.centre[1], z: p.level, h,
            text: `${p.name} ${fmtNum(p.volume, 1)} m3`
        }));
        const faces = el("hydro-dxf-volumes")?.checked
            ? ponds.map(p => ({ layer: "WASSER_SENKE_VOLUMEN", aci: 5, ...pondSolid(p, pondLevelForExport(p)) }))
            : [];
        download(name, buildDxf(exportItems(), { drape, origin, texts, faces }), "application/dxf");
    }

    function exportGeoJson() {
        const round = v => Math.round(v * 1000) / 1000;
        const xy = p => p.map(([e, n]) => [round(e), round(n)]);
        const features = [];
        for (const l of state.lines) {
            features.push({
                type: "Feature",
                properties: l.kind === "flow"
                    ? { kind: "flow_line", strahler: l.order, upstream_m2: Math.round(l.area) }
                    : { kind: "drop_path", length_m: round(l.length) },
                geometry: { type: "LineString", coordinates: xy(l.pts) }
            });
        }
        for (const p of state.polys) {
            const rings = p.rings.map(r => { const c = xy(r); c.push(c[0]); return c; });
            features.push({
                type: "Feature",
                properties: p.kind === "catchment"
                    ? { kind: "catchment", area_m2: Math.round(p.area), outlet_e: round(p.outlet[0]), outlet_n: round(p.outlet[1]) }
                    : pondProps(p),
                geometry: rings.length === 1 ? { type: "Polygon", coordinates: rings } : { type: "MultiPolygon", coordinates: rings.map(r => [r]) }
            });
        }
        download(`${baseName()}_LV95.geojson`, JSON.stringify({
            type: "FeatureCollection",
            name: baseName(),
            crs: { type: "name", properties: { name: "urn:ogc:def:crs:EPSG::2056" } },
            features
        }), "application/geo+json");
    }

    /* PNG of the current map in LV95 + world file (QGIS, ArcGIS, Rhino, AutoCAD). */
    async function exportPng() {
        const g = state.grid, kind = opt("hydro-overlay", "acc");
        let canvas;
        if (kind === "bafu") canvas = await bafuImage();
        else {
            const px = overlayPixels(kind);
            if (!px) { info("Choose a map to export."); return; }
            canvas = gridCanvas(px);
        }
        const res = g.nx * g.cell / canvas.width;
        const x0 = g.E0 - g.cell / 2, yTop = g.N0 - g.cell / 2 + g.ny * g.cell;
        const pgw = [res, 0, 0, -res, x0 + res / 2, yTop - res / 2].map(v => v.toFixed(6)).join("\r\n") + "\r\n";
        const name = `${baseName()}_${kind}_LV95`;
        canvas.toBlob(blob => download(`${name}.png`, blob));
        download(`${name}.pgw`, pgw, "text/plain");
    }

    /* ESRI ASCII grid of the current map values. */
    function exportAsc() {
        const g = state.grid, r = state.res, kind = opt("hydro-overlay", "acc");
        const arr = { acc: r.accM, depth: r.depth, twi: r.twi, slope: r.slope }[kind];
        if (!arr) { info("ASCII grid: choose flow accumulation, ponding depth, wetness index or slope."); return; }
        const lines = [
            `ncols ${g.nx}`, `nrows ${g.ny}`,
            `xllcorner ${(g.E0 - g.cell / 2).toFixed(3)}`, `yllcorner ${(g.N0 - g.cell / 2).toFixed(3)}`,
            `cellsize ${g.cell}`, "NODATA_value -9999"
        ];
        for (let j = g.ny - 1; j >= 0; j--) {
            const row = new Array(g.nx);
            for (let i = 0; i < g.nx; i++) {
                const v = arr[j * g.nx + i];
                row[i] = v === v ? (Math.abs(v) >= 100 ? v.toFixed(1) : v.toFixed(3)) : "-9999";
            }
            lines.push(row.join(" "));
        }
        download(`${baseName()}_${kind}_LV95.asc`, lines.join("\n") + "\n", "text/plain");
    }

    /* ============================================================
       UI
       ============================================================ */

    function updateButtons() {
        const ready = !!state.res && !state.busy;
        for (const id of ["hydro-path", "hydro-catchment", "hydro-dxf", "hydro-geojson", "hydro-png", "hydro-asc", "hydro-clear-picks", "hydro-ponds-csv", "hydro-ponds-obj", "hydro-ponds-stl"]) {
            if (el(id)) el(id).disabled = !ready;
        }
        if (el("hydro-run")) el("hydro-run").disabled = state.busy;
    }

    function clearPicks() {
        state.lines = state.lines.filter(l => l.kind === "flow");
        state.polys = state.polys.filter(p => p.kind === "sink");
        refresh();
    }

    function init() {
        el("hydro-run")?.addEventListener("click", analyse);
        el("hydro-path")?.addEventListener("click", () => startPick("path"));
        el("hydro-catchment")?.addEventListener("click", () => startPick("catchment"));
        el("hydro-clear-picks")?.addEventListener("click", clearPicks);
        el("hydro-threshold")?.addEventListener("change", () => { if (state.res) { buildStreams(); refresh(); } });
        el("hydro-smooth")?.addEventListener("change", () => { if (state.res) { buildStreams(); refresh(); } });
        for (const id of ["hydro-sink-depth", "hydro-sink-volume"]) {
            el(id)?.addEventListener("change", () => { if (state.res) { buildSinks(); refresh(); } });
        }
        el("hydro-overlay")?.addEventListener("change", refresh);
        el("hydro-show-map")?.addEventListener("change", drawMap);
        el("hydro-dxf")?.addEventListener("click", exportDxf);
        el("hydro-geojson")?.addEventListener("click", exportGeoJson);
        el("hydro-png")?.addEventListener("click", () => exportPng().catch(err => info(err.message)));
        el("hydro-asc")?.addEventListener("click", exportAsc);
        for (const id of ["hydro-rain", "hydro-coef"]) el(id)?.addEventListener("change", () => { if (state.res) { renderPonds(); refresh(); } });
        el("hydro-pond-fill")?.addEventListener("change", () => { if (state.res) draw3d(); });
        el("hydro-ponds-csv")?.addEventListener("click", exportPondsCsv);
        el("hydro-ponds-obj")?.addEventListener("click", exportPondsObj);
        el("hydro-ponds-stl")?.addEventListener("click", exportPondsStl);
        el("hydro-3d-mode")?.addEventListener("change", draw3d);
        el("hydro-3d-opacity")?.addEventListener("change", draw3d);
        setInterval(() => {
            const cloud = typeof currentPointCloud !== "undefined" ? currentPointCloud : null;
            if (cloud !== state.cloudSeen) { state.cloudSeen = cloud; if (state.grid) draw3d(); }
        }, 1500);
        updateButtons();
    }

    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
    else init();

    window.swissHydro = {
        state, analyse,
        _test: { core: CORE, chaikin, simplify, ringArea, buildDxf, hydroCore, buildSinks, pondSolid, pondScenario, levelFor }
    };
})();
