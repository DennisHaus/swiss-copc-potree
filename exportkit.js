/*
 * Swiss LiDAR Viewer - shared export helpers
 *
 *   download(name, data)  one file per click (browsers block or drop several
 *                         downloads fired in a row - why the old Rhino export
 *                         only delivered the texture)
 *   zip(files)            one ZIP for OBJ + MTL + PNG etc.; deflate via the
 *                         browser's CompressionStream when available
 *   rhino3dm(payload)     a real Rhino .3dm (meshes, layers, materials,
 *                         texture coordinates), written in a Web Worker with
 *                         McNeel's rhino3dm (WebAssembly, loaded on demand)
 *   stl(parts)            binary STL from triangle soups
 *   terrainSolid(...)     closed solid from a height grid: top, walls, base
 *   weld(soup)            triangle soup -> indexed mesh (shared vertices)
 *
 * window.swissExport
 */

(function () {
    "use strict";

    // pinned; .js + .wasm (window.SWISS_RHINO_URL overrides, e.g. for a self-hosted copy)
    const RHINO_URL = (typeof window !== "undefined" && window.SWISS_RHINO_URL) || "https://cdn.jsdelivr.net/npm/rhino3dm@8.35.0/";

    /* ============================================================
       download
       ============================================================ */

    function download(name, data, type = "application/octet-stream") {
        const blob = data instanceof Blob ? data : new Blob([data], { type });
        const a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = name;
        document.body.appendChild(a);
        a.click();
        // large files: keep the URL alive long enough for the browser to start
        setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 60000);
        window.usageCounter?.hit?.("downloads");
    }

    /* ============================================================
       ZIP (stored or deflated, UTF-8 names)
       ============================================================ */

    const CRC_TABLE = (() => {
        const t = new Uint32Array(256);
        for (let n = 0; n < 256; n++) {
            let c = n;
            for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
            t[n] = c >>> 0;
        }
        return t;
    })();

    function crc32(bytes) {
        let c = 0xffffffff;
        for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 255] ^ (c >>> 8);
        return (c ^ 0xffffffff) >>> 0;
    }

    async function toBytes(data) {
        if (data instanceof Uint8Array) return data;
        if (data instanceof ArrayBuffer) return new Uint8Array(data);
        if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        if (typeof data === "string") return new TextEncoder().encode(data);
        if (data && typeof data.arrayBuffer === "function") return new Uint8Array(await data.arrayBuffer());
        throw new Error("zip: unsupported data");
    }

    async function deflateRaw(bytes) {
        if (typeof CompressionStream === "undefined") return null;
        try {
            const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream("deflate-raw"));
            return new Uint8Array(await new Response(stream).arrayBuffer());
        } catch (error) {
            return null;
        }
    }

    /* files: [{ name, data }] -> Blob (application/zip) */
    async function zip(files) {
        const parts = [], central = [];
        let offset = 0;
        for (const f of files) {
            const raw = await toBytes(f.data);
            const name = new TextEncoder().encode(f.name);
            const crc = crc32(raw);
            let body = raw, method = 0;
            if (raw.length > 512 && !/\.(png|jpe?g|zip|3dm|laz)$/i.test(f.name)) {
                const d = await deflateRaw(raw);
                if (d && d.length < raw.length) { body = d; method = 8; }
            }
            if (body.length > 0xfffffffe || raw.length > 0xfffffffe || offset > 0xfffffffe) throw new Error("zip: file too large (> 4 GB)");

            const local = new DataView(new ArrayBuffer(30));
            local.setUint32(0, 0x04034b50, true);
            local.setUint16(4, 20, true);
            local.setUint16(6, 0x0800, true);             // UTF-8 names
            local.setUint16(8, method, true);
            local.setUint16(10, 0, true); local.setUint16(12, 0x21, true);   // 1980-01-01
            local.setUint32(14, crc, true);
            local.setUint32(18, body.length, true);
            local.setUint32(22, raw.length, true);
            local.setUint16(26, name.length, true);
            local.setUint16(28, 0, true);
            parts.push(local.buffer, name, body);

            const c = new DataView(new ArrayBuffer(46));
            c.setUint32(0, 0x02014b50, true);
            c.setUint16(4, 20, true); c.setUint16(6, 20, true);
            c.setUint16(8, 0x0800, true);
            c.setUint16(10, method, true);
            c.setUint16(12, 0, true); c.setUint16(14, 0x21, true);
            c.setUint32(16, crc, true);
            c.setUint32(20, body.length, true);
            c.setUint32(24, raw.length, true);
            c.setUint16(28, name.length, true);
            c.setUint32(42, offset, true);
            central.push(c.buffer, name);

            offset += 30 + name.length + body.length;
        }
        let size = 0;
        for (const p of central) size += p.byteLength;
        const end = new DataView(new ArrayBuffer(22));
        end.setUint32(0, 0x06054b50, true);
        end.setUint16(8, files.length, true);
        end.setUint16(10, files.length, true);
        end.setUint32(12, size, true);
        end.setUint32(16, offset, true);
        return new Blob([...parts, ...central, end.buffer], { type: "application/zip" });
    }

    /* ============================================================
       Meshes
       ============================================================ */

    /*
     * Closed solid from a height grid (row-major, j = north): top surface,
     * vertical walls along the four edges and a flat base at baseZ.
     * Vertices 0 .. nx*ny-1 are the top grid (so texture coordinates can be
     * computed from x, y alone). Coordinates: x0 + i*cell, y0 + j*cell, Z.
     */
    function terrainSolid(nx, ny, x0, y0, cell, Z, baseZ) {
        const n = nx * ny;
        const vert = new Float64Array((2 * n + 1) * 3);
        for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
            const k = j * nx + i, x = x0 + i * cell, y = y0 + j * cell;
            vert[k * 3] = x; vert[k * 3 + 1] = y; vert[k * 3 + 2] = Z[k];
            vert[(n + k) * 3] = x; vert[(n + k) * 3 + 1] = y; vert[(n + k) * 3 + 2] = baseZ;
        }
        const C = 2 * n;
        vert[C * 3] = x0 + (nx - 1) * cell / 2; vert[C * 3 + 1] = y0 + (ny - 1) * cell / 2; vert[C * 3 + 2] = baseZ;

        const tri = new Uint32Array(((nx - 1) * (ny - 1) * 2 + 4 * (nx - 1) + 4 * (ny - 1) + 2 * (nx - 1) + 2 * (ny - 1)) * 3);
        let o = 0;
        const t = (a, b, c) => { tri[o++] = a; tri[o++] = b; tri[o++] = c; };
        const P = (i, j) => j * nx + i, B = (i, j) => n + j * nx + i;
        for (let j = 0; j < ny - 1; j++) for (let i = 0; i < nx - 1; i++) {
            t(P(i, j), P(i + 1, j), P(i + 1, j + 1)); t(P(i, j), P(i + 1, j + 1), P(i, j + 1));
        }
        for (let i = 0; i < nx - 1; i++) { t(B(i, 0), B(i + 1, 0), P(i + 1, 0)); t(B(i, 0), P(i + 1, 0), P(i, 0)); }
        for (let i = 0, j = ny - 1; i < nx - 1; i++) { t(B(i + 1, j), B(i, j), P(i, j)); t(B(i + 1, j), P(i, j), P(i + 1, j)); }
        for (let j = 0; j < ny - 1; j++) { t(B(0, j + 1), B(0, j), P(0, j)); t(B(0, j + 1), P(0, j), P(0, j + 1)); }
        for (let j = 0, i = nx - 1; j < ny - 1; j++) { t(B(i, j), B(i, j + 1), P(i, j + 1)); t(B(i, j), P(i, j + 1), P(i, j)); }
        const ring = [];
        for (let i = 0; i < nx - 1; i++) ring.push(B(i, 0));
        for (let j = 0; j < ny - 1; j++) ring.push(B(nx - 1, j));
        for (let i = nx - 1; i > 0; i--) ring.push(B(i, ny - 1));
        for (let j = ny - 1; j > 0; j--) ring.push(B(0, j));
        for (let r = 0; r < ring.length; r++) t(C, ring[(r + 1) % ring.length], ring[r]);
        return { vert, tri };
    }

    /* open height grid (top surface only) */
    function terrainSheet(nx, ny, x0, y0, cell, Z) {
        const vert = new Float64Array(nx * ny * 3);
        for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
            const k = j * nx + i;
            vert[k * 3] = x0 + i * cell; vert[k * 3 + 1] = y0 + j * cell; vert[k * 3 + 2] = Z[k];
        }
        const tri = new Uint32Array((nx - 1) * (ny - 1) * 6);
        let o = 0;
        for (let j = 0; j < ny - 1; j++) for (let i = 0; i < nx - 1; i++) {
            const a = j * nx + i;
            tri[o++] = a; tri[o++] = a + 1; tri[o++] = a + nx + 1;
            tri[o++] = a; tri[o++] = a + nx + 1; tri[o++] = a + nx;
        }
        return { vert, tri };
    }

    /* triangle soup -> indexed mesh; vertices within tol share an index */
    function weld(T, tol = 0.001) {
        const q = v => Math.round(v / tol);
        const ids = new Map(), vert = [], tri = new Uint32Array(T.length / 3);
        for (let k = 0; k < T.length; k += 3) {
            const key = `${q(T[k])},${q(T[k + 1])},${q(T[k + 2])}`;
            let id = ids.get(key);
            if (id === undefined) { id = vert.length / 3; ids.set(key, id); vert.push(T[k], T[k + 1], T[k + 2]); }
            tri[k / 3] = id;
        }
        // drop triangles that collapsed
        const keep = [];
        for (let k = 0; k < tri.length; k += 3) {
            if (tri[k] !== tri[k + 1] && tri[k + 1] !== tri[k + 2] && tri[k] !== tri[k + 2]) keep.push(tri[k], tri[k + 1], tri[k + 2]);
        }
        return { vert: Float64Array.from(vert), tri: Uint32Array.from(keep) };
    }

    /* binary STL; parts: [{ vert, tri }] or Float32/64 soups; offset subtracted */
    function stl(parts, offset = [0, 0, 0], header = "Swiss LiDAR Viewer") {
        let count = 0;
        for (const p of parts) count += p.tri ? p.tri.length / 3 : p.length / 9;
        const buf = new ArrayBuffer(84 + count * 50), dv = new DataView(buf);
        for (let i = 0; i < Math.min(80, header.length); i++) dv.setUint8(i, header.charCodeAt(i) & 127);
        dv.setUint32(80, count, true);
        let o = 84;
        const write = (ax, ay, az, bx, by, bz, cx, cy, cz) => {
            const ux = bx - ax, uy = by - ay, uz = bz - az, vx = cx - ax, vy = cy - ay, vz = cz - az;
            let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
            const L = Math.hypot(nx, ny, nz) || 1;
            dv.setFloat32(o, nx / L, true); dv.setFloat32(o + 4, ny / L, true); dv.setFloat32(o + 8, nz / L, true);
            dv.setFloat32(o + 12, ax, true); dv.setFloat32(o + 16, ay, true); dv.setFloat32(o + 20, az, true);
            dv.setFloat32(o + 24, bx, true); dv.setFloat32(o + 28, by, true); dv.setFloat32(o + 32, bz, true);
            dv.setFloat32(o + 36, cx, true); dv.setFloat32(o + 40, cy, true); dv.setFloat32(o + 44, cz, true);
            o += 50;
        };
        const [ox, oy, oz] = offset;
        for (const p of parts) {
            if (p.tri) {
                const V = p.vert, T = p.tri;
                for (let k = 0; k < T.length; k += 3) {
                    const a = T[k] * 3, b = T[k + 1] * 3, c = T[k + 2] * 3;
                    write(V[a] - ox, V[a + 1] - oy, V[a + 2] - oz, V[b] - ox, V[b + 1] - oy, V[b + 2] - oz, V[c] - ox, V[c + 1] - oy, V[c + 2] - oz);
                }
            } else {
                for (let k = 0; k + 8 < p.length; k += 9) write(p[k] - ox, p[k + 1] - oy, p[k + 2] - oz, p[k + 3] - ox, p[k + 4] - oy, p[k + 5] - oz, p[k + 6] - ox, p[k + 7] - oy, p[k + 8] - oz);
            }
        }
        return buf;
    }

    /* OBJ text; meshes: [{ name, material, vert, tri, uv? }]; offset subtracted */
    function obj(meshes, { offset = [0, 0, 0], mtllib = null, comment = [] } = {}) {
        const out = comment.map(c => `# ${c}`);
        if (mtllib) out.push(`mtllib ${mtllib}`);
        const [ox, oy, oz] = offset;
        let base = 1;
        for (const m of meshes) {
            if (!m.tri.length) continue;
            out.push(`o ${m.name}`);
            if (m.material) out.push(`usemtl ${m.material}`);
            const V = m.vert;
            for (let k = 0; k < V.length; k += 3) out.push(`v ${(V[k] - ox).toFixed(3)} ${(V[k + 1] - oy).toFixed(3)} ${(V[k + 2] - oz).toFixed(3)}`);
            if (m.uv) for (let k = 0; k < m.uv.length; k += 2) out.push(`vt ${m.uv[k].toFixed(5)} ${m.uv[k + 1].toFixed(5)}`);
            const T = m.tri;
            for (let k = 0; k < T.length; k += 3) {
                const a = T[k] + base, b = T[k + 1] + base, c = T[k + 2] + base;
                out.push(m.uv ? `f ${a}/${a} ${b}/${b} ${c}/${c}` : `f ${a} ${b} ${c}`);
            }
            base += V.length / 3;
        }
        return out.join("\n") + "\n";
    }

    /* ============================================================
       GeoTIFF (float32, one strip, LV95 / LN02)
       ============================================================
       z: Float32Array, row 0 = NORTH; x0, yTop: outer corner of the top-left
       pixel; res: pixel size in m; NaN -> nodata.
    */
    function geotiff(z, width, height, x0, yTop, res, nodata = -9999) {
        const tags = [];
        const add = (tag, type, values) => tags.push({ tag, type, values });
        const SHORT = 3, LONG = 4, DOUBLE = 12, ASCII = 2;
        const keys = [1, 1, 0, 5,
            1024, 0, 1, 1,          // GTModelType: projected
            1025, 0, 1, 1,          // GTRasterType: PixelIsArea
            3072, 0, 1, 2056,       // ProjectedCSType: CH1903+ / LV95
            4096, 0, 1, 5728,       // VerticalCSType: LN02
            4099, 0, 1, 9001];      // VerticalUnits: metre
        const dataBytes = width * height * 4;
        add(256, LONG, [width]); add(257, LONG, [height]); add(258, SHORT, [32]); add(259, SHORT, [1]);
        add(262, SHORT, [1]); add(273, LONG, [0]); add(277, SHORT, [1]); add(278, LONG, [height]);
        add(279, LONG, [dataBytes]); add(284, SHORT, [1]); add(339, SHORT, [3]);
        add(33550, DOUBLE, [res, res, 0]); add(33922, DOUBLE, [0, 0, 0, x0, yTop, 0]);
        add(34735, SHORT, keys); add(42113, ASCII, String(nodata));

        const size = { 2: 1, 3: 2, 4: 4, 12: 8 };
        const count = t => (t.type === ASCII ? t.values.length + 1 : t.values.length);
        const ifdSize = 2 + tags.length * 12 + 4;
        let extra = 0;
        for (const t of tags) { const n = count(t) * size[t.type]; if (n > 4) extra += n + (n & 1); }
        const dataOffset = 8 + ifdSize + extra;
        const buf = new ArrayBuffer(dataOffset + dataBytes), dv = new DataView(buf);
        dv.setUint16(0, 0x4949, true); dv.setUint16(2, 42, true); dv.setUint32(4, 8, true);
        dv.setUint16(8, tags.length, true);
        let p = 8 + 2, ext = 8 + ifdSize;
        const writeVals = (o, t) => {
            if (t.type === ASCII) { for (let i = 0; i < t.values.length; i++) dv.setUint8(o + i, t.values.charCodeAt(i)); dv.setUint8(o + t.values.length, 0); return; }
            t.values.forEach((v, i) => {
                if (t.type === SHORT) dv.setUint16(o + i * 2, v, true);
                else if (t.type === LONG) dv.setUint32(o + i * 4, v, true);
                else dv.setFloat64(o + i * 8, v, true);
            });
        };
        for (const t of tags) {
            if (t.tag === 273) t.values = [dataOffset];
            dv.setUint16(p, t.tag, true); dv.setUint16(p + 2, t.type, true); dv.setUint32(p + 4, count(t), true);
            const n = count(t) * size[t.type];
            if (n <= 4) writeVals(p + 8, t);
            else { dv.setUint32(p + 8, ext, true); writeVals(ext, t); ext += n + (n & 1); }
            p += 12;
        }
        dv.setUint32(p, 0, true);
        const out = new Float32Array(buf, dataOffset, width * height);
        for (let i = 0; i < out.length; i++) out[i] = z[i] === z[i] ? z[i] : nodata;
        return buf;
    }

    /* ESRI ASCII grid (row 0 = north) */
    function asciiGrid(z, width, height, x0, yBottom, res, nodata = -9999) {
        const lines = [`ncols ${width}`, `nrows ${height}`, `xllcorner ${x0.toFixed(3)}`, `yllcorner ${yBottom.toFixed(3)}`, `cellsize ${res}`, `NODATA_value ${nodata}`];
        for (let j = 0; j < height; j++) {
            const row = new Array(width);
            for (let i = 0; i < width; i++) { const v = z[j * width + i]; row[i] = v === v ? v.toFixed(2) : String(nodata); }
            lines.push(row.join(" "));
        }
        return lines.join("\n") + "\n";
    }

    /* ============================================================
       Rhino .3dm
       ============================================================
       payload: {
         notes,
         layers:    [{ name, color: [r, g, b] }],
         materials: [{ name, color: [r, g, b], texture: "file.png" | null }],
         meshes:    [{ name, layer, material, vert: Float64Array, tri: Uint32Array, uv?: Float32Array }]
       }
    */

    /* pure: also runs inside the worker (source is copied there) */
    function build3dm(rh, payload) {
        const doc = new rh.File3dm();
        doc.settings().modelUnitSystem = rh.UnitSystem.Meters;
        // document user text (Rhino: _GetDocumentUserText / Document Properties)
        for (const [k, v] of Object.entries(payload.strings || {})) { try { doc.strings().set(k, String(v)); } catch (error) { /* older builds */ } }
        const layerIds = (payload.layers || []).map(l => {
            const layer = new rh.Layer();
            layer.name = l.name;
            layer.color = { r: l.color[0], g: l.color[1], b: l.color[2], a: 255 };
            if (l.plotWeight) layer.plotWeight = l.plotWeight;            // mm, used when printing / in Rhino's print display
            return doc.layers().add(layer);
        });
        const matIds = (payload.materials || []).map(m => {
            const mat = new rh.Material();
            mat.name = m.name;
            mat.diffuseColor = { r: m.color[0], g: m.color[1], b: m.color[2], a: 255 };
            if (m.texture) mat.setBitmapTextureFilename(m.texture);
            doc.materials().add(mat);
            return doc.materials().count - 1;
        });
        // polylines: { name, layer, points: [x, y, z, ...], closed }
        for (const c of payload.curves || []) {
            const n = c.points.length / 3;
            if (n < 2) continue;
            const pts = new rh.Point3dList(n + 1);
            for (let k = 0; k < c.points.length; k += 3) pts.add(c.points[k], c.points[k + 1], c.points[k + 2]);
            if (c.closed) pts.add(c.points[0], c.points[1], c.points[2]);
            const at = new rh.ObjectAttributes();
            at.name = c.name || "";
            if (c.layer !== undefined && layerIds[c.layer] !== undefined) at.layerIndex = layerIds[c.layer];
            doc.objects().add(new rh.PolylineCurve(pts), at);
        }
        for (const m of payload.meshes || []) {
            if (!m.tri.length) continue;
            const mesh = new rh.Mesh();
            const V = mesh.vertices(), F = mesh.faces(), U = mesh.textureCoordinates();
            try { V.useDoublePrecisionVertices = true; } catch (error) { /* older builds */ }
            for (let k = 0; k < m.vert.length; k += 3) V.add(m.vert[k], m.vert[k + 1], m.vert[k + 2]);
            if (m.uv) for (let k = 0; k < m.uv.length; k += 2) U.add(m.uv[k], m.uv[k + 1]);
            for (let k = 0; k < m.tri.length; k += 3) F.addTriFace(m.tri[k], m.tri[k + 1], m.tri[k + 2]);
            mesh.normals().computeNormals();
            mesh.compact();
            const at = new rh.ObjectAttributes();
            at.name = m.name;
            if (m.layer !== undefined && layerIds[m.layer] !== undefined) at.layerIndex = layerIds[m.layer];
            if (m.material !== undefined && m.material >= 0 && matIds[m.material] !== undefined) {
                at.materialSource = rh.ObjectMaterialSource.MaterialFromObject;
                at.materialIndex = matIds[m.material];
            }
            doc.objects().add(mesh, at);
        }
        return doc.toByteArray();
    }

    let rhinoMain = null;
    function rhinoOnMainThread() {
        if (!rhinoMain) {
            rhinoMain = new Promise((resolve, reject) => {
                const go = () => window.rhino3dm({ locateFile: f => RHINO_URL + f }).then(resolve, reject);
                if (window.rhino3dm) return go();
                const s = document.createElement("script");
                s.src = RHINO_URL + "rhino3dm.min.js";
                s.onload = go;
                s.onerror = () => reject(new Error("rhino3dm could not be loaded"));
                document.head.appendChild(s);
            }).catch(error => { rhinoMain = null; throw error; });
        }
        return rhinoMain;
    }

    /* payload -> Uint8Array (.3dm), in a worker so the page stays usable */
    function rhino3dm(payload, onStatus) {
        onStatus?.("Writing Rhino file…");
        return new Promise((resolve, reject) => {
            let worker = null;
            try {
                const src = `importScripts(${JSON.stringify(RHINO_URL + "rhino3dm.min.js")});
                    const build3dm = ${build3dm.toString()};
                    onmessage = e => {
                        rhino3dm({ locateFile: f => ${JSON.stringify(RHINO_URL)} + f }).then(rh => {
                            const bytes = build3dm(rh, e.data);
                            postMessage({ bytes }, [bytes.buffer]);
                        }).catch(err => postMessage({ error: String(err && err.message || err) }));
                    };`;
                const url = URL.createObjectURL(new Blob([src], { type: "text/javascript" }));
                worker = new Worker(url);
                URL.revokeObjectURL(url);
            } catch (error) {
                worker = null;
            }
            const fallback = () => rhinoOnMainThread().then(rh => resolve(build3dm(rh, payload)), reject);
            if (!worker) { fallback(); return; }
            worker.onmessage = e => {
                worker.terminate();
                if (e.data.error) { console.warn("[export] rhino worker:", e.data.error); fallback(); }
                else resolve(e.data.bytes);
            };
            worker.onerror = e => { worker.terminate(); console.warn("[export] rhino worker:", e.message); fallback(); };
            // copied, not transferred: the fallback may still need the arrays here
            worker.postMessage(payload);
        });
    }

    /* ============================================================
       9 Export: shortcut buttons (data-export="<id of the real button>")
       ============================================================ */

    function initShortcuts() {
        const buttons = [...document.querySelectorAll("[data-export]")];
        if (!buttons.length) return;
        const sync = () => {
            for (const b of buttons) {
                const target = document.getElementById(b.dataset.export);
                b.disabled = !target || target.disabled;
                b.hidden = !target;
            }
        };
        for (const b of buttons) {
            b.addEventListener("click", () => {
                const target = document.getElementById(b.dataset.export);
                if (target && !target.disabled) target.click();
            });
        }
        sync();
        setInterval(sync, 1000);
    }
    if (typeof document !== "undefined" && document.addEventListener && typeof document.querySelectorAll === "function") {
        if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", initShortcuts);
        else initShortcuts();
    }

    window.swissExport = { download, zip, crc32, terrainSolid, terrainSheet, weld, stl, obj, geotiff, asciiGrid, rhino3dm, build3dm, RHINO_URL };
})();
