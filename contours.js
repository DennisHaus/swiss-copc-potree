/*
 * Swiss LiDAR Viewer - 3.3 Contour lines (Höhenkurven)
 *
 * From swissALTI3D for the area and resolution set in 3.1 (window.swissTopo
 * plan / loadGrid); a drawn polygon clips the lines at its outline:
 *
 *   gap          height gap in m (any value > 0), levels on round heights
 *   weights      one line weight, or two: every X-th line is an index
 *                contour (Zählkurve), on whole multiples of gap × X
 *   smoothing    optional Gaussian smoothing of the terrain before tracing,
 *                then simplification and corner rounding of the lines
 *
 * Method: marching squares on the cell-centre grid (saddles resolved by the
 * cell's mean), segments chained into polylines by shared grid edges,
 * closed where they close. Levels are shifted by 0.01 mm internally so no
 * grid value lies exactly on a contour.
 *
 * Shown in the 3D viewer (ribbons at their height, drawn after the point
 * cloud like the water layers) and exported in LV95:
 *   Rhino .3dm   polylines on two layers with print widths (plot weight, mm)
 *   DXF          3D polylines (or flat), layers HOEHENKURVEN / HOEHENKURVEN_ZAEHL
 *   SVG          plan at a chosen scale, stroke widths in mm (Illustrator layers)
 *   GeoJSON      LineStrings with elevation and index flag
 */

(function () {
    "use strict";

    /* ============================================================
       CORE (pure)
       ============================================================ */

    /*
     * z: Float32Array, row-major, row 0 = SOUTH; NaN = no data.
     * Returns [{ level, closed, pts: [[i, j], ...] }] in grid units
     * (i, j fractional; i along E, j along N).
     */
    function trace(z, nx, ny, levels) {
        const H = (nx - 1) * ny;                                  // horizontal edges first
        const edgeH = (i, j) => j * (nx - 1) + i;                // (i,j)-(i+1,j)
        const edgeV = (i, j) => H + j * nx + i;                  // (i,j)-(i,j+1)
        const lo = levels[0], step = levels.length > 1 ? levels[1] - levels[0] : 1;
        const SHIFT = 1e-5;

        // segments per level: pairs of edge ids
        const segs = levels.map(() => []);
        for (let j = 0; j < ny - 1; j++) {
            for (let i = 0; i < nx - 1; i++) {
                const a = z[j * nx + i], b = z[j * nx + i + 1], c = z[(j + 1) * nx + i + 1], d = z[(j + 1) * nx + i];
                if (!(a === a && b === b && c === c && d === d)) continue;
                const mn = Math.min(a, b, c, d), mx = Math.max(a, b, c, d);
                let k0 = Math.ceil((mn - lo - SHIFT) / step), k1 = Math.floor((mx - lo - SHIFT) / step);
                if (k0 < 0) k0 = 0;
                if (k1 > levels.length - 1) k1 = levels.length - 1;
                if (k1 < k0) continue;
                const B = edgeH(i, j), R = edgeV(i + 1, j), T = edgeH(i, j + 1), Lf = edgeV(i, j);
                for (let k = k0; k <= k1; k++) {
                    const L = levels[k] + SHIFT;
                    const code = (a >= L ? 1 : 0) | (b >= L ? 2 : 0) | (c >= L ? 4 : 0) | (d >= L ? 8 : 0);
                    const S = segs[k];
                    switch (code) {
                        case 1: case 14: S.push(B, Lf); break;
                        case 2: case 13: S.push(B, R); break;
                        case 3: case 12: S.push(Lf, R); break;
                        case 4: case 11: S.push(R, T); break;
                        case 6: case 9: S.push(B, T); break;
                        case 7: case 8: S.push(Lf, T); break;
                        case 5: {                                      // a, c above
                            if ((a + b + c + d) / 4 >= L) S.push(B, R, T, Lf); else S.push(B, Lf, R, T);
                            break;
                        }
                        case 10: {                                     // b, d above
                            if ((a + b + c + d) / 4 >= L) S.push(B, Lf, R, T); else S.push(B, R, T, Lf);
                            break;
                        }
                        default: break;                                // 0, 15
                    }
                }
            }
        }

        // edge id + level -> grid point
        const point = (e, L) => {
            if (e < H) {
                const j = Math.floor(e / (nx - 1)), i = e - j * (nx - 1);
                const za = z[j * nx + i], zb = z[j * nx + i + 1];
                return [i + (L - za) / (zb - za), j];
            }
            const r = e - H, j = Math.floor(r / nx), i = r - j * nx;
            const za = z[j * nx + i], zb = z[(j + 1) * nx + i];
            return [i, j + (L - za) / (zb - za)];
        };

        const out = [];
        levels.forEach((level, k) => {
            const S = segs[k], n = S.length / 2;
            if (!n) return;
            const adj = new Map();                                   // edge -> [segment, segment]
            for (let s = 0; s < n; s++) {
                for (const e of [S[2 * s], S[2 * s + 1]]) {
                    const l = adj.get(e);
                    if (l) l.push(s); else adj.set(e, [s]);
                }
            }
            const used = new Uint8Array(n);
            const L = level + SHIFT;
            const walk = (s0, startEdge) => {
                const edges = [startEdge];
                let s = s0, e = startEdge;
                for (;;) {
                    used[s] = 1;
                    e = S[2 * s] === e ? S[2 * s + 1] : S[2 * s];
                    edges.push(e);
                    const l = adj.get(e);
                    const next = l && l.find(t => !used[t]);
                    if (next === undefined) break;
                    s = next;
                }
                const closed = edges.length > 3 && edges[edges.length - 1] === edges[0];
                if (closed) edges.pop();
                out.push({ level, closed, pts: edges.map(ed => point(ed, L)) });
            };
            // open lines first (they start on an edge used by one segment only)
            for (let s = 0; s < n; s++) {
                if (used[s]) continue;
                const ea = S[2 * s], eb = S[2 * s + 1];
                if (adj.get(ea).length === 1) walk(s, ea);
                else if (adj.get(eb).length === 1) walk(s, eb);
            }
            for (let s = 0; s < n; s++) if (!used[s]) walk(s, S[2 * s]);
        });
        return out;
    }

    /* NaN-aware Gaussian smoothing (3 box passes per axis), sigma in cells */
    function smooth(z, nx, ny, sigma) {
        if (!(sigma > 0.3)) return z;
        const r = Math.max(1, Math.round(Math.sqrt(12 * sigma * sigma / 3 + 1) / 2 - 0.5));
        let src = Float32Array.from(z), tmp = new Float32Array(z.length);
        const pass = (from, to, horizontal) => {
            const len = horizontal ? nx : ny, lines = horizontal ? ny : nx;
            for (let q = 0; q < lines; q++) {
                const idx = t => (horizontal ? q * nx + t : t * nx + q);
                let sum = 0, cnt = 0;
                for (let t = -r; t <= r; t++) { const tt = Math.min(len - 1, Math.max(0, t)); const v = from[idx(tt)]; if (v === v) { sum += v; cnt++; } }
                for (let t = 0; t < len; t++) {
                    const self = from[idx(t)];
                    to[idx(t)] = self === self && cnt ? sum / cnt : self;
                    const outT = Math.max(0, t - r), inT = Math.min(len - 1, t + r + 1);
                    const vo = from[idx(outT)], vi = from[idx(inT)];
                    if (vo === vo) { sum -= vo; cnt--; }
                    if (vi === vi) { sum += vi; cnt++; }
                }
            }
        };
        for (let it = 0; it < 3; it++) { pass(src, tmp, true); pass(tmp, src, false); }
        for (let k = 0; k < z.length; k++) if (!(z[k] === z[k])) src[k] = NaN;
        return src;
    }

    function simplify(pts, tol, closed) {
        if (pts.length < 4) return pts;
        const work = closed ? [...pts, pts[0]] : pts;
        const keep = new Uint8Array(work.length);
        keep[0] = keep[work.length - 1] = 1;
        const stack = [[0, work.length - 1]];
        while (stack.length) {
            const [a, b] = stack.pop();
            const [ax, ay] = work[a], [bx, by] = work[b];
            const L = Math.hypot(bx - ax, by - ay);
            let best = -1, dmax = tol;
            for (let k = a + 1; k < b; k++) {
                const d = L > 1e-12
                    ? Math.abs((bx - ax) * (ay - work[k][1]) - (ax - work[k][0]) * (by - ay)) / L
                    : Math.hypot(work[k][0] - ax, work[k][1] - ay);
                if (d > dmax) { dmax = d; best = k; }
            }
            if (best > 0) { keep[best] = 1; stack.push([a, best], [best, b]); }
        }
        const out = work.filter((_, k) => keep[k]);
        if (closed) out.pop();
        return out.length >= (closed ? 3 : 2) ? out : pts;
    }

    function chaikin(pts, closed, iterations = 2) {
        let p = pts;
        for (let it = 0; it < iterations && p.length > 2; it++) {
            const q = closed ? [] : [p[0]];
            const n = closed ? p.length : p.length - 1;
            for (let k = 0; k < n; k++) {
                const a = p[k], b = p[(k + 1) % p.length];
                q.push([0.75 * a[0] + 0.25 * b[0], 0.75 * a[1] + 0.25 * b[1]], [0.25 * a[0] + 0.75 * b[0], 0.25 * a[1] + 0.75 * b[1]]);
            }
            if (!closed) q.push(p[p.length - 1]);
            p = q;
        }
        return p;
    }

    function lengthOf(pts, closed) {
        let s = 0;
        for (let k = 1; k < pts.length; k++) s += Math.hypot(pts[k][0] - pts[k - 1][0], pts[k][1] - pts[k - 1][1]);
        if (closed && pts.length > 2) s += Math.hypot(pts[0][0] - pts[pts.length - 1][0], pts[0][1] - pts[pts.length - 1][1]);
        return s;
    }

    function levelsBetween(z, gap) {
        let mn = Infinity, mx = -Infinity;
        for (const v of z) if (v === v) { if (v < mn) mn = v; if (v > mx) mx = v; }
        const out = [];
        if (!(mx > mn)) return out;
        const k0 = Math.ceil(mn / gap), k1 = Math.floor(mx / gap);
        for (let k = k0; k <= k1; k++) out.push(Math.round(k * gap * 1e6) / 1e6);
        return out;
    }

    /*
     * Whole pipeline in LV95 metres. grid: { z, nx, ny, x0, y0, res }
     * (x0, y0: centre of cell 0, 0). opts: gap, every (0 = one weight),
     * smoothM, minLength, lineSmooth.
     */
    function contours(grid, opts) {
        const { nx, ny, x0, y0, res } = grid;
        const z = smooth(grid.z, nx, ny, (opts.smoothM || 0) / res);
        const levels = levelsBetween(z, opts.gap);
        if (!levels.length) return { lines: [], levels: 0 };
        const raw = trace(z, nx, ny, levels);
        const lines = [];
        for (const r of raw) {
            // grid units -> metres, drop repeated points
            let pts = [];
            for (const [i, j] of r.pts) {
                const p = [x0 + i * res, y0 + j * res];
                const q = pts[pts.length - 1];
                if (!q || Math.abs(q[0] - p[0]) > 1e-6 || Math.abs(q[1] - p[1]) > 1e-6) pts.push(p);
            }
            if (pts.length < 2 || (r.closed && pts.length < 3)) continue;
            if (lengthOf(pts, r.closed) < (opts.minLength || 0)) continue;
            pts = simplify(pts, res * 0.15, r.closed);
            if (opts.lineSmooth) pts = chaikin(pts, r.closed);
            const k = Math.round(r.level / opts.gap);
            const index = opts.every > 1 && ((k % opts.every) + opts.every) % opts.every === 0;
            lines.push({ level: r.level, index, closed: r.closed, pts });
        }
        return { lines, levels: levels.length };
    }

    /* ============================================================
       STATE AND SETTINGS
       ============================================================ */

    const el = id => document.getElementById(id);
    const info = t => { if (el("cont-info")) el("cont-info").textContent = t; };
    const status = t => { if (typeof setStatus === "function") setStatus(t); };
    const state = { result: null, key: "", plan: null, busy: false, group: null, scene: null, cloudSeen: null };
    const MAX_VERTICES = 4e6;

    function settings() {
        const two = (el("cont-weights")?.value || "two") === "two";
        return {
            gap: Math.max(0.05, Number(el("cont-gap")?.value) || 1),
            every: two ? Math.max(2, Math.round(Number(el("cont-every")?.value) || 5)) : 0,
            thin: Math.max(0.01, Number(el("cont-thin")?.value) || 0.13),
            thick: Math.max(0.01, Number(el("cont-thick")?.value) || 0.35),
            smoothM: Number(el("cont-smooth")?.value || 0),
            minLength: Number(el("cont-min")?.value || 0),
            lineSmooth: el("cont-round")?.checked !== false
        };
    }

    function updateWeightUI() {
        const two = (el("cont-weights")?.value || "two") === "two";
        for (const id of ["cont-two-row"]) if (el(id)) el(id).hidden = !two;
        if (el("cont-thin-label")) el("cont-thin-label").textContent = two ? "Contour line weight (mm)" : "Line weight (mm)";
    }

    async function generate() {
        if (state.busy) return state.result;
        state.busy = true;
        updateButtons();
        try {
            const T = window.swissTopo;
            if (!T?.plan || !T?.loadGrid) throw new Error("Topography module not loaded.");
            const p = T.plan();
            const o = settings();
            const key = JSON.stringify([p.minE, p.minN, p.maxE, p.maxN, p.res, o.gap, o.every, o.smoothM, o.minLength, o.lineSmooth, p.polygon || null]);
            if (state.result && key === state.key) return state.result;
            if (p.cells > 30e6) throw new Error(`${(p.cells / 1e6).toFixed(0)} M cells – choose a coarser resolution or a smaller area.`);

            const z = await T.loadGrid(p);
            status("Tracing contour lines…");
            info("Tracing contour lines…");
            await new Promise(r => setTimeout(r, 0));
            const t0 = performance.now();
            const r = contours({ z, nx: p.nx, ny: p.ny, x0: p.minE + p.res / 2, y0: p.minN + p.res / 2, res: p.res }, o);
            const vertices = r.lines.reduce((s, l) => s + l.pts.length, 0);
            if (vertices > MAX_VERTICES) throw new Error(`${(vertices / 1e6).toFixed(1)} M vertices – choose a larger height gap or a coarser resolution.`);

            state.result = r;
            state.key = key;
            state.plan = p;
            state.opts = o;
            const n = r.lines.length, idx = r.lines.filter(l => l.index).length;
            const range = r.lines.length ? `${Math.min(...r.lines.map(l => l.level))} – ${Math.max(...r.lines.map(l => l.level))} m` : "–";
            info(`${n.toLocaleString("de-CH")} lines on ${r.levels} levels (${range}), every ${o.gap} m` +
                (o.every ? `, ${idx.toLocaleString("de-CH")} index lines every ${o.gap * o.every} m` : "") +
                `. ${p.label}, ${p.res} m grid${o.smoothM ? `, terrain smoothed ${o.smoothM} m` : ""}. ${((performance.now() - t0) / 1000).toFixed(1)} s.`);
            status("Contour lines ready.");
            draw3d();
            return r;
        } catch (error) {
            console.error("[contours]", error);
            info(error.message);
            status(`Contour lines failed: ${error.message}`);
            return null;
        } finally {
            state.busy = false;
            updateButtons();
        }
    }

    /* settings changed after generating: redraw automatically only if lines are shown */
    function settingsChanged() {
        if (state.result && state.group) generate();
    }

    /* ============================================================
       3D VIEW
       ============================================================ */

    /*
     * Ribbons with a constant width ON SCREEN (like a drawn line): each vertex
     * sits on the centre line and is pushed sideways in the vertex shader by
     * uWidthPx pixels at its distance. Then the same depth offset as the
     * water layers, so the point squares in front do not hide the lines.
     */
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

    function material(colour, opacity, widthPx, onTop) {
        return new THREE.ShaderMaterial({
            uniforms: {
                uColor: { value: new THREE.Color(colour) }, uOpacity: { value: opacity }, uWidthPx: { value: widthPx },
                uBias: { value: 0.3 }, uPxPerUnit: { value: 0 }, uPxConst: { value: 0 }
            },
            vertexShader: VERT, fragmentShader: FRAG,
            transparent: opacity < 1, depthWrite: false, depthTest: !onTop, side: THREE.DoubleSide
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

    function clear3d() {
        if (!state.group) return;
        state.group.parent?.remove(state.group);
        state.group.traverse(o => { o.geometry?.dispose?.(); o.material?.dispose?.(); });
        state.group = null;
        window.ATMO?.invalidate?.();
    }

    /* ribbon geometry: centre-line vertices twice (side -1 / +1) with the line direction */
    function ribbons(lines, o) {
        let nv = 0, ni = 0;
        for (const l of lines) { const n = l.pts.length + (l.closed ? 1 : 0); nv += n * 2; ni += (n - 1) * 6; }
        const pos = new Float32Array(nv * 3), side = new Float32Array(nv), dir = new Float32Array(nv * 2), idx = new Uint32Array(ni);
        let v = 0, t = 0;
        for (const l of lines) {
            const P = l.closed ? [...l.pts, l.pts[0]] : l.pts, n = P.length, z = l.level + 0.05;
            for (let k = 0; k < n; k++) {
                let a = P[Math.max(0, k - 1)], b = P[Math.min(n - 1, k + 1)];
                if (l.closed && (k === 0 || k === n - 1)) { a = P[n - 2]; b = P[1]; }
                const tx = b[0] - a[0], ty = b[1] - a[1], L = Math.hypot(tx, ty) || 1;
                for (let q = 0; q < 2; q++) {
                    const m = v + 2 * k + q;
                    pos[m * 3] = P[k][0] - o[0]; pos[m * 3 + 1] = P[k][1] - o[1]; pos[m * 3 + 2] = z;
                    side[m] = q ? -1 : 1; dir[m * 2] = tx / L; dir[m * 2 + 1] = ty / L;
                }
                if (k + 1 < n) {
                    const q = v + 2 * k;
                    idx[t++] = q; idx[t++] = q + 1; idx[t++] = q + 3; idx[t++] = q; idx[t++] = q + 3; idx[t++] = q + 2;
                }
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

    function draw3d() {
        clear3d();
        const r = state.result;
        if (!r || !el("cont-show")?.checked || typeof viewer === "undefined" || !viewer?.scene || typeof THREE === "undefined") return;
        if (!state.scene) {
            state.scene = new THREE.Scene();
            if (window.swissOverlayScene) window.swissOverlayScene(state.scene, 15);
            else viewer.scene.scene.add(state.scene);
        }
        const p = state.plan, o = state.opts, [dx, dy] = worldOffset();
        const origin = [p.minE, p.minN];
        const thinPx = 1.2, thickPx = Math.min(5, Math.max(thinPx, thinPx * o.thick / o.thin));
        const colour = el("cont-colour")?.value || "#ff9a1f";
        // "top": always visible, also through forest canopy and buildings
        const onTop = (el("cont-depth")?.value || "top") === "top";
        const group = new THREE.Group();
        group.name = "swiss-contours";
        group.position.set(origin[0] + dx, origin[1] + dy, 0);
        const plain = r.lines.filter(l => !l.index), index = r.lines.filter(l => l.index);
        if (plain.length) { const m = new THREE.Mesh(ribbons(plain, origin), material(colour, 0.9, thinPx, onTop)); m.renderOrder = 30; m.frustumCulled = false; group.add(m); }
        if (index.length) { const m = new THREE.Mesh(ribbons(index, origin), material(colour, 1, thickPx, onTop)); m.renderOrder = 31; m.frustumCulled = false; group.add(m); }
        group.traverse(m => { if (m.isMesh) m.onBeforeRender = updateBias; });
        state.scene.add(group);
        state.group = group;
        window.ATMO?.invalidate?.();
    }

    /* camera looks at the lines from the south-east, from above */
    function zoomTo() {
        const p = state.plan;
        if (!p || typeof viewer === "undefined" || !viewer?.scene?.view) return;
        const r = state.result, [dx, dy] = worldOffset();
        let zMin = Infinity, zMax = -Infinity;
        for (const l of r?.lines || []) { if (l.level < zMin) zMin = l.level; if (l.level > zMax) zMax = l.level; }
        if (!(zMax >= zMin)) { zMin = 500; zMax = 500; }
        const cx = (p.minE + p.maxE) / 2 + dx, cy = (p.minN + p.maxN) / 2 + dy, cz = (zMin + zMax) / 2;
        const size = Math.max(p.maxE - p.minE, p.maxN - p.minN);
        const target = new THREE.Vector3(cx, cy, cz);
        const pos = new THREE.Vector3(cx + 0.45 * size, cy - 0.75 * size, zMax + 0.7 * size);
        if (typeof viewer.scene.view.setView === "function") viewer.scene.view.setView(pos, target, 700);
        else { viewer.scene.view.position.copy(pos); viewer.scene.view.lookAt(target); }
    }

    /* ============================================================
       EXPORT
       ============================================================ */

    function names() {
        const p = state.plan, o = state.opts;
        const absolute = !!el("topo-abs")?.checked;
        const origin = absolute ? [0, 0] : [Math.round(((p.minE + p.maxE) / 2) / 100) * 100, Math.round(((p.minN + p.maxN) / 2) / 100) * 100];
        const base = `contours_${Math.round(p.minE)}_${Math.round(p.minN)}_${o.gap}m${o.every ? `_index${o.gap * o.every}m` : ""}`;
        return { origin, absolute, base: `${base}_LV95${absolute ? "" : `_origin_${origin[0]}_${origin[1]}`}` };
    }

    const LAYERS = [
        { name: "Hoehenkurven", dxf: "HOEHENKURVEN", aci: 8, color: [110, 110, 110] },
        { name: "Zaehlkurven", dxf: "HOEHENKURVEN_ZAEHL", aci: 7, color: [30, 30, 30] }
    ];

    async function exportRhino() {
        const r = await generate();
        if (!r) return;
        const o = state.opts, { origin, base } = names();
        const curves = r.lines.map(l => {
            const pts = new Float64Array(l.pts.length * 3);
            l.pts.forEach((q, k) => { pts[k * 3] = q[0] - origin[0]; pts[k * 3 + 1] = q[1] - origin[1]; pts[k * 3 + 2] = l.level; });
            return { name: `${l.level} m`, layer: l.index ? 1 : 0, points: pts, closed: l.closed };
        });
        const layers = o.every
            ? [{ name: LAYERS[0].name, color: LAYERS[0].color, plotWeight: o.thin }, { name: LAYERS[1].name, color: LAYERS[1].color, plotWeight: o.thick }]
            : [{ name: LAYERS[0].name, color: LAYERS[0].color, plotWeight: o.thin }];
        const bytes = await window.swissExport.rhino3dm({
            strings: {
                origin_LV95_E: origin[0], origin_LV95_N: origin[1],
                coordinates: origin[0] ? `Local: LV95 = x + ${origin[0]}, y + ${origin[1]}; heights LN02 (absolute)` : "Absolute LV95, heights LN02",
                contour_gap_m: o.gap, index_every: o.every || "none", source: "swissALTI3D © swisstopo"
            },
            layers, meshes: [], curves
        }, status);
        window.swissExport.download(`${base}.3dm`, bytes, "application/octet-stream");
        status(`Contour lines exported (Rhino, ${curves.length} polylines; print widths ${o.thin}${o.every ? ` / ${o.thick}` : ""} mm on the layers).`);
    }

    async function exportDxf() {
        const r = await generate();
        if (!r) return;
        const flat = (el("cont-dxf-z")?.value || "3d") === "flat";
        const { origin, base } = names();
        const f = v => v.toFixed(3), out = [];
        const g = (c, v) => out.push(String(c), String(v));
        const used = state.opts.every ? LAYERS : [LAYERS[0]];
        g(0, "SECTION"); g(2, "HEADER"); g(9, "$ACADVER"); g(1, "AC1009"); g(9, "$INSUNITS"); g(70, 6); g(0, "ENDSEC");
        g(0, "SECTION"); g(2, "TABLES"); g(0, "TABLE"); g(2, "LAYER"); g(70, used.length);
        for (const l of used) { g(0, "LAYER"); g(2, l.dxf); g(70, 0); g(62, l.aci); g(6, "CONTINUOUS"); }
        g(0, "ENDTAB"); g(0, "ENDSEC");
        g(0, "SECTION"); g(2, "ENTITIES");
        for (const l of r.lines) {
            const layer = (l.index ? LAYERS[1] : LAYERS[0]).dxf, z = flat ? 0 : l.level;
            g(0, "POLYLINE"); g(8, layer); g(66, 1); g(10, 0); g(20, 0); g(30, 0);
            g(70, (l.closed ? 1 : 0) + 8);
            for (const [e, n] of l.pts) { g(0, "VERTEX"); g(8, layer); g(10, f(e - origin[0])); g(20, f(n - origin[1])); g(30, f(z)); g(70, 32); }
            g(0, "SEQEND"); g(8, layer);
        }
        g(0, "ENDSEC"); g(0, "EOF");
        window.swissExport.download(`${base}${flat ? "_flat" : "_3D"}.dxf`, out.join("\r\n") + "\r\n", "application/dxf");
        status(`Contour lines exported (DXF, ${r.lines.length} polylines${flat ? ", flat" : ", at their heights"}).`);
    }

    async function exportSvg() {
        const r = await generate();
        if (!r) return;
        const p = state.plan, o = state.opts;
        const scale = Number(el("cont-scale")?.value || 1000);
        const mm = 1000 / scale;                                            // mm on paper per m
        const W = (p.maxE - p.minE) * mm, H = (p.maxN - p.minN) * mm;
        const X = e => ((e - p.minE) * mm).toFixed(2), Y = n => ((p.maxN - n) * mm).toFixed(2);
        const path = l => "M" + l.pts.map(([e, n]) => `${X(e)} ${Y(n)}`).join("L") + (l.closed ? "Z" : "");
        const colour = "#000000";
        const group = (id, lines, w) => `  <g id="${id}" fill="none" stroke="${colour}" stroke-width="${w}" stroke-linejoin="round" stroke-linecap="round">\n` +
            lines.map(l => `    <path data-z="${l.level}" d="${path(l)}"/>`).join("\n") + "\n  </g>";
        const svg = [
            `<?xml version="1.0" encoding="UTF-8"?>`,
            `<!-- Contour lines from swissALTI3D © swisstopo. Scale 1:${scale}. LV95 extent E ${p.minE}–${p.maxE}, N ${p.minN}–${p.maxN}. ` +
            `Gap ${o.gap} m${o.every ? `, index every ${o.gap * o.every} m` : ""}. Units: mm on paper. -->`,
            `<svg xmlns="http://www.w3.org/2000/svg" width="${W.toFixed(2)}mm" height="${H.toFixed(2)}mm" viewBox="0 0 ${W.toFixed(2)} ${H.toFixed(2)}">`,
            group("Hoehenkurven", r.lines.filter(l => !l.index), o.thin),
            o.every ? group("Zaehlkurven", r.lines.filter(l => l.index), o.thick) : "",
            `</svg>`
        ].filter(Boolean).join("\n");
        window.swissExport.download(`contours_${Math.round(p.minE)}_${Math.round(p.minN)}_${o.gap}m${o.every ? `_index${o.gap * o.every}m` : ""}_1-${scale}.svg`, svg, "image/svg+xml");
        status(`Contour lines exported (SVG 1:${scale}, ${W.toFixed(0)} × ${H.toFixed(0)} mm).`);
    }

    async function exportGeoJson() {
        const r = await generate();
        if (!r) return;
        const p = state.plan, o = state.opts;
        const rd = v => Math.round(v * 1000) / 1000;
        const features = r.lines.map(l => ({
            type: "Feature",
            properties: { elevation_m: l.level, index: l.index, closed: l.closed },
            geometry: { type: "LineString", coordinates: (l.closed ? [...l.pts, l.pts[0]] : l.pts).map(([e, n]) => [rd(e), rd(n), l.level]) }
        }));
        window.swissExport.download(`contours_${Math.round(p.minE)}_${Math.round(p.minN)}_${o.gap}m${o.every ? `_index${o.gap * o.every}m` : ""}_LV95.geojson`, JSON.stringify({
            type: "FeatureCollection", crs: { type: "name", properties: { name: "urn:ogc:def:crs:EPSG::2056" } }, features
        }), "application/geo+json");
        status(`Contour lines exported (GeoJSON, ${features.length} lines).`);
    }

    /* ============================================================
       UI
       ============================================================ */

    function updateButtons() {
        for (const id of ["cont-run", "cont-3dm", "cont-dxf", "cont-svg", "cont-geojson"]) if (el(id)) el(id).disabled = state.busy;
        for (const id of ["cont-clear", "cont-zoom"]) if (el(id)) el(id).disabled = state.busy || !state.result;
    }

    function run(fn) {
        return () => fn().catch(error => { console.error("[contours]", error); info(error.message); status(`Export failed: ${error.message}`); });
    }

    function init() {
        el("cont-run")?.addEventListener("click", () => { if (el("cont-show")) el("cont-show").checked = true; generate(); });
        el("cont-clear")?.addEventListener("click", () => { clear3d(); state.result = null; state.key = ""; info("Contour lines removed."); updateButtons(); });
        el("cont-3dm")?.addEventListener("click", run(exportRhino));
        el("cont-dxf")?.addEventListener("click", run(exportDxf));
        el("cont-svg")?.addEventListener("click", run(exportSvg));
        el("cont-geojson")?.addEventListener("click", run(exportGeoJson));
        el("cont-weights")?.addEventListener("change", () => { updateWeightUI(); settingsChanged(); });
        for (const id of ["cont-gap", "cont-every", "cont-smooth", "cont-min", "cont-round"]) el(id)?.addEventListener("change", settingsChanged);
        for (const id of ["cont-thin", "cont-thick", "cont-colour"]) el(id)?.addEventListener("change", () => { if (state.result) { state.opts = { ...state.opts, ...pick(settings(), ["thin", "thick"]) }; draw3d(); } });
        el("cont-show")?.addEventListener("change", draw3d);
        el("cont-depth")?.addEventListener("change", draw3d);
        el("cont-zoom")?.addEventListener("click", zoomTo);
        // the 3D layer follows the point cloud (its offset decides where it goes)
        setInterval(() => {
            const cloud = typeof currentPointCloud !== "undefined" ? currentPointCloud : null;
            if (cloud !== state.cloudSeen) { state.cloudSeen = cloud; if (state.result) draw3d(); }
        }, 1500);
        updateWeightUI();
        updateButtons();
    }

    function pick(o, keys) { const r = {}; for (const k of keys) r[k] = o[k]; return r; }

    if (typeof document !== "undefined" && document.addEventListener) {
        if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
        else init();
    }

    window.swissContours = { generate, state, zoomTo, _test: { trace, smooth, contours, levelsBetween, simplify, chaikin } };
})();
