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

        /* binary min-heap on (key, value) in typed arrays */
        function Heap(capacity) {
            const keys = new Float64Array(capacity), vals = new Int32Array(capacity);
            let n = 0;
            return {
                get size() { return n; },
                push(k, v) {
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
            const heap = Heap(N);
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

        /* Ponding areas: connected cells deeper than minDepth. */
        function sinks(r, minDepth, minVolume) {
            const { nx, ny, cell, depth } = r;
            const N = nx * ny, label = new Int32Array(N).fill(-1), out = [];
            const stack = new Int32Array(N);
            for (let s = 0; s < N; s++) {
                if (label[s] >= 0 || !(depth[s] >= minDepth)) continue;
                const id = out.length;
                let top = 0, n = 0, vol = 0, max = 0;
                stack[top++] = s; label[s] = id;
                while (top) {
                    const c = stack[--top];
                    n++; vol += depth[c]; if (depth[c] > max) max = depth[c];
                    const ci = c % nx, cj = (c / nx) | 0;
                    for (let d = 0; d < 8; d += 2) {                  // 4-neighbours
                        const i = ci + DI[d], j = cj + DJ[d];
                        if (i < 0 || j < 0 || i >= nx || j >= ny) continue;
                        const k = j * nx + i;
                        if (label[k] < 0 && depth[k] >= minDepth) { label[k] = id; stack[top++] = k; }
                    }
                }
                out.push({ id, cells: n, area: n * cell * cell, volume: vol * cell * cell, maxDepth: max });
            }
            const keep = out.filter(s => s.volume >= minVolume);
            return { label, list: keep };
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
    const MAX_CELLS = 4.5e6;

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
        pick: null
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

    function chooseCell(w, h) {
        const v = opt("hydro-res", "auto");
        if (v !== "auto") return Number(v);
        for (const cell of [0.5, 1, 2]) if ((w / cell) * (h / cell) <= MAX_CELLS && (cell >= 1 || w * h <= 0.4e6)) return cell;
        return 2;
    }

    async function buildGrid() {
        const b = chosenArea();
        const w = b.maxE - b.minE, h = b.maxN - b.minN;
        if (w * h > 4.2e6) throw new Error(`Area too large (${(w * h / 1e6).toFixed(1)} km²): at most about 2 × 2 km.`);
        const cell = chooseCell(w, h);
        const nx = Math.floor(w / cell), ny = Math.floor(h / cell);
        if (nx * ny > MAX_CELLS) throw new Error(`${cell} m is too fine for this area – choose a coarser resolution.`);

        status("Loading swissALTI3D…");
        const terrain = await swissLoadAltiArea(b, cell < 2 ? 0.5 : 2, text => status(text));
        if (terrain.missing === terrain.tiles) throw new Error("No swissALTI3D terrain for this area.");

        const E0 = b.minE + cell / 2, N0 = b.minN + cell / 2;
        const bare = new Float32Array(nx * ny);
        for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) bare[j * nx + i] = terrain.at(E0 + i * cell, N0 + j * cell);

        const z = Float32Array.from(bare);
        const building = new Uint8Array(nx * ny);
        let buildingNote = "";

        if (el("hydro-buildings")?.checked && window.swissBuildings3D?.loadBuildings) {
            try {
                const B = await window.swissBuildings3D.loadBuildings({ area: b, terrainAt: (e, n) => terrain.at(e, n), onProgress: t => status(t) });
                const grid = { minE: b.minE, minN: b.minN, cell, nx, ny };
                window.swissSurfaces.rasteriseTriangles(B.triangles, grid);
                const shift = window.swissSurfaces?.current()?.check?.shift || 0;
                let n = 0;
                for (let k = 0; k < z.length; k++) {
                    const r = grid.z[k] + shift;
                    if (r === r && r > z[k] + 0.5) { z[k] = r; building[k] = 1; n++; }
                }
                buildingNote = `, ${(n * cell * cell).toLocaleString("de-CH")} m² of buildings as obstacles`;
            } catch (error) {
                console.warn("[hydro] buildings:", error);
                buildingNote = " (buildings could not be loaded)";
            }
        }

        return { E0, N0, cell, nx, ny, z, terrain: bare, building, area: b, buildingNote };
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
                `${state.lines.filter(l => l.kind === "flow").length} flow lines, ${state.sinkInfo.count} ponding areas ` +
                `(${Math.round(state.sinkInfo.volume).toLocaleString("de-CH")} m³). ${s} s. ` +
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

    function buildSinks() {
        const minDepth = Number(opt("hydro-sink-depth", 0.1));
        const s = CORE.sinks(state.res, minDepth, Number(opt("hydro-sink-volume", 1)));
        state.polys = state.polys.filter(p => p.kind !== "sink");
        const keep = new Set(s.list.map(x => x.id));
        const g = state.grid;
        let volume = 0;
        for (const sink of s.list) {
            const rings = cornerRings(CORE.rings(s.label, g.nx, g.ny, v => v === sink.id));
            if (!rings.length) continue;
            volume += sink.volume;
            state.polys.push({ kind: "sink", rings, area: sink.area, volume: sink.volume, maxDepth: sink.maxDepth });
        }
        state.sinkInfo = { count: keep.size, volume };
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

    function startPick(kind) {
        if (!state.res) { info("Run the analysis first."); return; }
        if (!map) return;
        if (state.pick) { map.off("click", state.pick); state.pick = null; map.getContainer().style.cursor = ""; }
        state.pick = event => {
            map.getContainer().style.cursor = "";
            state.pick = null;
            const [e, n] = proj4("EPSG:4326", "EPSG:2056", [event.latlng.lng, event.latlng.lat]);
            kind === "path" ? pathFrom(e, n) : catchmentAt(e, n);
        };
        map.getContainer().style.cursor = "crosshair";
        map.once("click", state.pick);
        info(kind === "path" ? "Click where the drop of water starts." : "Click the point the catchment drains to (snaps to the nearest flow line).");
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

    /* BAFU map for the analysis area as an image in LV95 (WMS GetMap). */
    function bafuImage() {
        const g = state.grid;
        if (state.bafuImage) return Promise.resolve(state.bafuImage);
        const x0 = g.E0 - g.cell / 2, y0 = g.N0 - g.cell / 2;
        const W = Math.min(2048, g.nx), H = Math.max(1, Math.round(W * g.ny / g.nx));
        const url = new URL(WMS_URL);
        Object.entries({
            SERVICE: "WMS", VERSION: "1.3.0", REQUEST: "GetMap", LAYERS: BAFU_LAYER, STYLES: "",
            CRS: "EPSG:2056", BBOX: [x0, y0, x0 + g.nx * g.cell, y0 + g.ny * g.cell].join(","),
            WIDTH: String(W), HEIGHT: String(H), FORMAT: "image/png", TRANSPARENT: "true"
        }).forEach(([k, v]) => url.searchParams.set(k, v));
        return new Promise((resolve, reject) => {
            const img = new Image();
            img.crossOrigin = "anonymous";
            img.onload = () => {
                const c = document.createElement("canvas");
                c.width = W; c.height = H;
                c.getContext("2d").drawImage(img, 0, 0);
                state.bafuImage = c;
                resolve(c);
            };
            img.onerror = () => reject(new Error("The BAFU map could not be loaded (wms.geo.admin.ch)."));
            img.src = url.toString();
        });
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
        const showMap = el("hydro-show-map")?.checked !== false;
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
                    .bindTooltip(`Ponding area ${fmtArea(p.area)}, ${p.volume.toFixed(1)} m³, max. ${p.maxDepth.toFixed(2)} m`, { sticky: true })
                    .addTo(state.mapLayer);
            }
        }
    }

    function legend(text) { if (el("hydro-legend")) el("hydro-legend").textContent = text; }

    /* ============================================================
       DISPLAY: 3D (map draped on the terrain, lines on top)
       ============================================================ */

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
        state.group3d.traverse(o => { o.geometry?.dispose?.(); o.material?.map?.dispose?.(); o.material?.dispose?.(); });
        state.group3d = null;
        window.ATMO?.invalidate?.();
    }

    async function draw3d() {
        clear3d();
        if (!el("hydro-show-3d")?.checked || !state.grid) return;
        if (typeof viewer === "undefined" || !viewer?.scene?.scene || typeof THREE === "undefined") return;

        const g = state.grid;
        const extent = currentTile && typeof swissTileExtentLV95 === "function" ? swissTileExtentLV95(0) : g.area;
        const [dx, dy] = worldOffset(extent);
        const group = new THREE.Group();
        group.name = "hydro";
        const setAttr = (geo, name, attr) => (geo.setAttribute ? geo.setAttribute(name, attr) : geo.addAttribute(name, attr));

        // draped map
        const kind = opt("hydro-overlay", "acc");
        let canvas = null;
        if (kind === "bafu") {
            try { canvas = await bafuImage(); } catch (error) { info(error.message); }
        } else {
            const px = overlayPixels(kind);
            if (px) canvas = gridCanvas(px);
        }
        if (canvas) {
            const step = Math.max(1, Math.ceil(Math.max(g.nx, g.ny) / 400));
            const cx = Math.ceil(g.nx / step), cy = Math.ceil(g.ny / step);
            const W = g.nx * g.cell, H = g.ny * g.cell, x0 = g.E0 - g.cell / 2, y0 = g.N0 - g.cell / 2;
            const pos = new Float32Array((cx + 1) * (cy + 1) * 3), uv = new Float32Array((cx + 1) * (cy + 1) * 2);
            for (let b = 0; b <= cy; b++) for (let a = 0; a <= cx; a++) {
                const e = x0 + Math.min(W, a * step * g.cell), n = y0 + Math.min(H, b * step * g.cell);
                const v = (b * (cx + 1) + a);
                pos.set([e + dx, n + dy, terrainAt(e, n) + 0.25], v * 3);
                uv.set([(e - x0) / W, (n - y0) / H], v * 2);
            }
            const index = [];
            for (let b = 0; b < cy; b++) for (let a = 0; a < cx; a++) {
                const v = b * (cx + 1) + a;
                index.push(v, v + 1, v + cx + 2, v, v + cx + 2, v + cx + 1);
            }
            const geo = new THREE.BufferGeometry();
            setAttr(geo, "position", new THREE.BufferAttribute(pos, 3));
            setAttr(geo, "uv", new THREE.BufferAttribute(uv, 2));
            geo.setIndex(index);
            const tex = new THREE.CanvasTexture(canvas);
            tex.magFilter = THREE.NearestFilter;
            const mesh = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({
                map: tex, transparent: true, depthWrite: false, side: THREE.DoubleSide, opacity: 0.9
            }));
            mesh.renderOrder = 5;
            group.add(mesh);
        }

        // lines
        const addLines = (list, colour, lift) => {
            const p = [];
            for (const pts of list) {
                for (let k = 0; k + 1 < pts.length; k++) {
                    const [a, b] = [pts[k], pts[k + 1]];
                    p.push(a[0] + dx, a[1] + dy, terrainAt(a[0], a[1]) + lift, b[0] + dx, b[1] + dy, terrainAt(b[0], b[1]) + lift);
                }
            }
            if (!p.length) return;
            const geo = new THREE.BufferGeometry();
            setAttr(geo, "position", new THREE.Float32BufferAttribute(p, 3));
            const lines = new THREE.LineSegments(geo, new THREE.LineBasicMaterial({ color: new THREE.Color(colour) }));
            lines.renderOrder = 10;
            group.add(lines);
        };
        for (let o = 1; o <= 6; o++) {
            addLines(state.lines.filter(l => l.kind === "flow" && Math.min(l.order, 6) === o).map(l => l.pts), ORDER_COLOURS[o - 1], 0.35);
        }
        addLines(state.lines.filter(l => l.kind === "path").map(l => l.pts), "#e63946", 0.5);
        addLines(state.polys.filter(p => p.kind === "catchment").flatMap(p => p.rings.map(r => [...r, r[0]])), "#7b2cbf", 0.45);
        addLines(state.polys.filter(p => p.kind === "sink").flatMap(p => p.rings.map(r => [...r, r[0]])), "#1d3557", 0.4);

        state.group3d = group;
        viewer.scene.scene.add(group);
        window.ATMO?.invalidate?.();
    }

    function refresh() {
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
    function buildDxf(items, { drape, origin = [0, 0] }) {
        const [oE, oN] = origin;
        const f = v => v.toFixed(3);
        const out = [];
        const g = (c, v) => out.push(String(c), String(v));
        const layers = new Map();
        for (const it of items) layers.set(it.layer, it.aci);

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
        download(name, buildDxf(exportItems(), { drape, origin }), "application/dxf");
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
                    : { kind: "ponding_area", area_m2: Math.round(p.area), volume_m3: round(p.volume), max_depth_m: round(p.maxDepth) },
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
        for (const id of ["hydro-path", "hydro-catchment", "hydro-dxf", "hydro-geojson", "hydro-png", "hydro-asc", "hydro-clear-picks"]) {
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
        el("hydro-show-3d")?.addEventListener("change", draw3d);
        el("hydro-dxf")?.addEventListener("click", exportDxf);
        el("hydro-geojson")?.addEventListener("click", exportGeoJson);
        el("hydro-png")?.addEventListener("click", () => exportPng().catch(err => info(err.message)));
        el("hydro-asc")?.addEventListener("click", exportAsc);
        updateButtons();
    }

    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
    else init();

    window.swissHydro = {
        state, analyse,
        _test: { core: CORE, chaikin, simplify, ringArea, buildDxf, hydroCore }
    };
})();
