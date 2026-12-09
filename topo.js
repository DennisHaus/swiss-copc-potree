/*
 * Swiss LiDAR Viewer - 3.4 Terrain download (and 3.1 Area and resolution of 3 Topography)
 *
 * swissALTI3D (0.5 m, or 2 m for coarse grids) for a chosen extent:
 *   tile, print area, map view, own model + margin, or custom E / N / size
 * resampled to 0.5 / 1 / 2 / 5 / 10 m (cell centres; at 0.5 m these are
 * exactly the swissALTI3D pixels), up to 10 × 10 km.
 *
 * Formats (LV95, heights LN02):
 *   GeoTIFF   float32, EPSG:2056 + 5728, nodata -9999      (QGIS, ArcGIS, Rhino plug-ins)
 *   ASC       ESRI ASCII grid
 *   XYZ       E N H per line (CSV)
 *   3DM       Rhino mesh (closed solid with base, or open surface)
 *   OBJ       mesh (ZIP)
 *   STL       closed solid
 * Meshes are local (LV95 minus origin, rounded to 100 m; origin in the file
 * name and the Rhino document text) unless "absolute" is ticked; STL is
 * always local (32-bit numbers).
 */

(function () {
    "use strict";

    const el = id => document.getElementById(id);
    const info = t => { if (el("topo-info")) el("topo-info").textContent = t; };
    const status = t => { if (typeof setStatus === "function") setStatus(t); };

    const LIMITS = { raster: 30e6, xyz: 5e6, mesh: 4e6 };     // cells
    let busy = false;

    function extent() {
        const which = el("topo-extent")?.value || "tile";
        if (which === "custom") {
            const e = Number(el("topo-e")?.value), n = Number(el("topo-n")?.value);
            const w = Number(el("topo-w")?.value || 1000), h = Number(el("topo-h")?.value || 1000);
            if (!(e > 2.4e6 && n > 1.0e6)) throw new Error("Enter the centre E / N in LV95.");
            return { minE: e - w / 2, maxE: e + w / 2, minN: n - h / 2, maxN: n + h / 2, label: "custom" };
        }
        if (which === "area") {
            const b = window.swissArea?.bbox?.();
            if (!b) throw new Error("No area drawn: use “Draw area” in Map and search (left).");
            return { ...b, label: "drawn area", polygon: window.swissArea.polygon() };
        }
        if (which === "print") {
            const a = window.swissPrint?.area;
            if (!a || !(a.cE === a.cE)) throw new Error("No print area set (7 3D Print).");
            return { minE: a.cE - a.w / 2, maxE: a.cE + a.w / 2, minN: a.cN - a.h / 2, maxN: a.cN + a.h / 2, label: "print area" };
        }
        if (which === "model") {
            const b = window.swissDesign?.bbox?.();
            if (!b) throw new Error("No own model loaded.");
            const m = 100;
            return { minE: b.minE - m, maxE: b.maxE + m, minN: b.minN - m, maxN: b.maxN + m, label: "own model + 100 m" };
        }
        if (which === "view") {
            if (typeof map === "undefined" || !map) throw new Error("The map is not ready.");
            const bb = map.getBounds();
            const c = [bb.getSouthWest(), bb.getNorthWest(), bb.getNorthEast(), bb.getSouthEast()].map(p => proj4("EPSG:4326", "EPSG:2056", [p.lng, p.lat]));
            return { minE: Math.min(...c.map(p => p[0])), maxE: Math.max(...c.map(p => p[0])), minN: Math.min(...c.map(p => p[1])), maxN: Math.max(...c.map(p => p[1])), label: "map view" };
        }
        if (!currentTile || typeof swissTileExtentLV95 !== "function") throw new Error("Select a tile first (or choose another extent).");
        return { ...swissTileExtentLV95(0), label: "tile" };
    }

    function plan() {
        const b = extent();
        const res = Number(el("topo-res")?.value || 1);
        // snap to the resolution, so pixel edges fall on round coordinates
        const minE = Math.floor(b.minE / res) * res, minN = Math.floor(b.minN / res) * res;
        const maxE = Math.ceil(b.maxE / res) * res, maxN = Math.ceil(b.maxN / res) * res;
        const nx = Math.round((maxE - minE) / res), ny = Math.round((maxN - minN) / res);
        const tiles = (Math.floor((maxE - 1e-6) / 1000) - Math.floor(minE / 1000) + 1) * (Math.floor((maxN - 1e-6) / 1000) - Math.floor(minN / 1000) + 1);
        return { ...b, minE, minN, maxE, maxN, res, nx, ny, cells: nx * ny, tiles, polygon: b.polygon || null };
    }

    function describe() {
        try {
            const p = plan();
            info(`${p.label}: ${Math.round(p.maxE - p.minE)} × ${Math.round(p.maxN - p.minN)} m at ${p.res} m = ` +
                `${p.nx} × ${p.ny} cells (${(p.cells / 1e6).toFixed(2)} M), ${p.tiles} swissALTI3D tile${p.tiles > 1 ? "s" : ""}.` +
                (p.tiles > 121 ? " Too large: at most 10 × 10 km." : "") +
                (p.res < 2 && p.tiles > 9 ? " 0.5 / 1 m only up to 3 × 3 km – choose 2 m or coarser." : ""));
        } catch (error) {
            info(error.message);
        }
    }

    /* heights at cell centres, row 0 = SOUTH (j = north index); clip: NaN outside a drawn polygon */
    async function loadGrid(p, { clip = true } = {}) {
        if (p.tiles > 121) throw new Error("Area too large: at most 10 × 10 km.");
        if (p.res < 2 && p.tiles > 9) throw new Error("0.5 / 1 m only up to 3 × 3 km – choose 2 m or coarser.");
        const gsd = p.res < 2 ? 0.5 : 2;
        const terrain = await swissLoadAltiArea(p, gsd, t => status(t), 121);
        if (terrain.missing === terrain.tiles) throw new Error("No swissALTI3D terrain for this area.");
        status("Sampling terrain…");
        await new Promise(r => setTimeout(r, 0));
        const z = new Float32Array(p.nx * p.ny);
        for (let j = 0; j < p.ny; j++) {
            const n = p.minN + (j + 0.5) * p.res;
            for (let i = 0; i < p.nx; i++) z[j * p.nx + i] = terrain.at(p.minE + (i + 0.5) * p.res, n);
        }
        if (clip && p.polygon && window.swissArea?.mask) {
            window.swissArea.mask(z, p.nx, p.ny, p.minE + p.res / 2, p.minN + p.res / 2, p.res);
        }
        return z;
    }

    function northUp(z, nx, ny) {
        const out = new Float32Array(nx * ny);
        for (let j = 0; j < ny; j++) out.set(z.subarray((ny - 1 - j) * nx, (ny - j) * nx), j * nx);
        return out;
    }

    function fillNaN(z, nx, ny) {
        // meshes cannot have holes: fill gaps from the nearest values
        if (window.swissSurfaces?.fillGaps) { window.swissSurfaces.fillGaps(z, nx, ny); return; }
        let last = 0;
        for (let k = 0; k < z.length; k++) { if (z[k] === z[k]) last = z[k]; else z[k] = last; }
    }

    async function run(format) {
        if (busy) return;
        busy = true;
        updateButtons();
        try {
            const X = window.swissExport;
            const p = plan();
            const limit = format === "tif" || format === "asc" ? LIMITS.raster : format === "xyz" ? LIMITS.xyz : LIMITS.mesh;
            if (p.cells > limit) throw new Error(`${(p.cells / 1e6).toFixed(1)} M cells is too many for ${format.toUpperCase()} (max. ${limit / 1e6} M) – choose a coarser resolution or a smaller extent.`);
            const mesh = !(format === "tif" || format === "asc" || format === "xyz");
            // meshes need a full grid: they use the bounding box of a drawn area
            const z = await loadGrid(p, { clip: !mesh });
            const base = `swissALTI3D_${Math.round(p.minE)}_${Math.round(p.minN)}_${p.nx * p.res}x${p.ny * p.res}m_${p.res}m`;

            if (format === "tif") {
                X.download(`${base}_LV95.tif`, X.geotiff(northUp(z, p.nx, p.ny), p.nx, p.ny, p.minE, p.maxN, p.res), "image/tiff");
            } else if (format === "asc") {
                X.download(`${base}_LV95.asc`, X.asciiGrid(northUp(z, p.nx, p.ny), p.nx, p.ny, p.minE, p.minN, p.res), "text/plain");
            } else if (format === "xyz") {
                const lines = ["E,N,H"];
                for (let j = 0; j < p.ny; j++) for (let i = 0; i < p.nx; i++) {
                    const v = z[j * p.nx + i];
                    if (v === v) lines.push(`${(p.minE + (i + 0.5) * p.res).toFixed(2)},${(p.minN + (j + 0.5) * p.res).toFixed(2)},${v.toFixed(2)}`);
                }
                X.download(`${base}_LV95.xyz`, lines.join("\n") + "\n", "text/csv");
            } else {
                fillNaN(z, p.nx, p.ny);
                let zMin = Infinity;
                for (const v of z) if (v < zMin) zMin = v;
                const closed = format === "stl" || el("topo-closed")?.checked !== false;
                const x0 = p.minE + p.res / 2, y0 = p.minN + p.res / 2;
                const mesh = closed ? X.terrainSolid(p.nx, p.ny, x0, y0, p.res, z, Math.floor(zMin) - Number(el("topo-base")?.value || 10))
                                    : X.terrainSheet(p.nx, p.ny, x0, y0, p.res, z);
                const absolute = format !== "stl" && !!el("topo-abs")?.checked;
                const origin = absolute ? [0, 0, 0] : [Math.round(((p.minE + p.maxE) / 2) / 100) * 100, Math.round(((p.minN + p.maxN) / 2) / 100) * 100, 0];
                const name = `${base}_LV95${absolute ? "" : `_origin_${origin[0]}_${origin[1]}`}`;
                const note = absolute ? "Absolute LV95, heights LN02" : `Local: LV95 = x + ${origin[0]}, y + ${origin[1]}; heights LN02 (absolute)`;

                if (format === "stl") {
                    X.download(`${name}.stl`, X.stl([mesh], origin, `swissALTI3D origin ${origin[0]} ${origin[1]}`), "model/stl");
                } else if (format === "obj") {
                    const text = X.obj([{ name: "terrain", vert: mesh.vert, tri: mesh.tri }], {
                        offset: origin, comment: ["swissALTI3D © swisstopo (Swiss LiDAR Viewer)", note, "Rhino OBJ import: keep 'Map OBJ Y to Rhino Z' OFF."]
                    });
                    X.download(`${name}_obj.zip`, await X.zip([{ name: `${name}.obj`, data: text }]), "application/zip");
                } else {
                    if (origin[0] || origin[1]) for (let k = 0; k < mesh.vert.length; k += 3) { mesh.vert[k] -= origin[0]; mesh.vert[k + 1] -= origin[1]; }
                    const bytes = await X.rhino3dm({
                        strings: { origin_LV95_E: origin[0], origin_LV95_N: origin[1], coordinates: note, source: "swissALTI3D © swisstopo", resolution_m: p.res },
                        layers: [{ name: "Terrain", color: [232, 229, 222] }],
                        materials: [{ name: "terrain", color: [232, 229, 222] }],
                        meshes: [{ name: `terrain ${p.res} m`, layer: 0, material: 0, vert: mesh.vert, tri: mesh.tri }]
                    }, status);
                    X.download(`${name}.3dm`, bytes, "application/octet-stream");
                }
            }
            status(`Topography exported (${format.toUpperCase()}, ${p.res} m, ${p.nx} × ${p.ny}).`);
        } catch (error) {
            console.error("[topo]", error);
            info(error.message);
            status(`Topography export failed: ${error.message}`);
        } finally {
            busy = false;
            updateButtons();
        }
    }

    function updateButtons() {
        for (const id of ["topo-tif", "topo-asc", "topo-xyz", "topo-3dm", "topo-obj", "topo-stl"]) if (el(id)) el(id).disabled = busy;
    }

    function init() {
        const map_ = { "topo-tif": "tif", "topo-asc": "asc", "topo-xyz": "xyz", "topo-3dm": "3dm", "topo-obj": "obj", "topo-stl": "stl" };
        for (const [id, f] of Object.entries(map_)) el(id)?.addEventListener("click", () => run(f));
        for (const id of ["topo-extent", "topo-res", "topo-e", "topo-n", "topo-w", "topo-h"]) el(id)?.addEventListener("change", describe);
        window.swissArea?.onChange(() => { if (el("topo-extent")?.value === "area") describe(); });
        el("topo-extent")?.addEventListener("change", () => {
            const custom = el("topo-extent").value === "custom";
            if (el("topo-custom")) el("topo-custom").hidden = !custom;
            if (custom && !Number(el("topo-e")?.value) && currentTile && typeof swissTileExtentLV95 === "function") {
                const t = swissTileExtentLV95(0);
                el("topo-e").value = Math.round((t.minE + t.maxE) / 2);
                el("topo-n").value = Math.round((t.minN + t.maxN) / 2);
            }
        });
        el("topo-fold")?.addEventListener("toggle", describe);
        updateButtons();
    }

    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
    else init();

    window.swissTopo = { run, plan, loadGrid, extent };
})();
