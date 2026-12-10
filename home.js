/* ============================================================
   HOME SCREEN
   On start-up a random Central Swiss summit tile is loaded,
   coloured with SWISSIMAGE and slowly orbited behind a landing
   overlay. Only tiles that swisstopo serves as COPC are listed,
   because they stream in seconds; if one of them is ever missing
   its COPC asset it is skipped.

   Skip the home screen with ?home=0 in the URL.
   ============================================================ */

(function () {
    "use strict";

    // name, LV95 E/N of the summit, height (m a.s.l.), canton.
    // All ten tiles are served as COPC (swisstopo flight 2024), so
    // they stream in a few seconds. Pilatus, Stanserhorn and
    // Bürgenstock only exist as plain LAZ (2019/2020) and take over
    // a minute; add them back once swisstopo publishes COPC there.
    const SUMMITS = [
        { name: "Rigi Kulm",            e: 2679519, n: 1212281, h: 1797, ct: "SZ" },
        { name: "Rigi Scheidegg",       e: 2682459, n: 1209047, h: 1661, ct: "SZ" },
        { name: "Wildspitz · Rossberg", e: 2686488, n: 1215458, h: 1580, ct: "ZG" },
        { name: "Grosser Mythen",       e: 2695030, n: 1209497, h: 1898, ct: "SZ" },
        { name: "Chli Mythen",          e: 2694703, n: 1210717, h: 1811, ct: "SZ" },
        { name: "Hochstuckli",          e: 2693567, n: 1212640, h: 1566, ct: "SZ" },
        { name: "Fronalpstock",         e: 2691252, n: 1202705, h: 1922, ct: "SZ" },
        { name: "Chaiserstock",         e: 2698234, n: 1198281, h: 2515, ct: "SZ" },
        { name: "Druesberg",            e: 2706090, n: 1206854, h: 2282, ct: "SZ" },
        { name: "Ortstock",             e: 2714965, n: 1198249, h: 2717, ct: "SZ" }
    ];

    const ORBIT_SECONDS = 100;   // one full turn
    const state = {
        orbit: null,
        overlay: null,
        summit: null,
        order: [],
        cursor: 0,
        busy: false
    };

    function shuffle(list) {
        const a = list.slice();
        for (let i = a.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [a[i], a[j]] = [a[j], a[i]];
        }
        return a;
    }

    function kmId(summit) {
        return `${Math.floor(summit.e / 1000)}-${Math.floor(summit.n / 1000)}`;
    }

    function sleep(ms) {
        return new Promise(resolve => setTimeout(resolve, ms));
    }

    /* ---------- overlay ---------- */

    function buildOverlay() {
        const el = document.createElement("div");
        el.id = "home-overlay";
        el.innerHTML = `
            <div class="home-inner">
                <div class="home-kicker">swisstopo swissSURFACE3D · LV95</div>
                <h1 class="home-title">Swiss LiDAR Viewer</h1>
                <p class="home-lead">Point clouds, terrain, water and print models for any square kilometre of Switzerland.</p>
                <div class="home-place">
                    <span class="home-dot"></span>
                    <span id="home-place-text">Looking for a summit…</span>
                </div>
                <div class="home-actions">
                    <button type="button" id="home-enter" class="primary">Start</button>
                    <button type="button" id="home-next">Another summit</button>
                </div>
            </div>`;
        document.body.appendChild(el);

        el.addEventListener("click", event => {
            if (event.target === el) {
                closeOverlay();
            }
        });
        el.querySelector("#home-enter").addEventListener("click", closeOverlay);
        el.querySelector("#home-next").addEventListener("click", () => nextSummit());
        document.addEventListener("keydown", event => {
            if (event.key === "Escape" && state.overlay) {
                closeOverlay();
            }
        });

        state.overlay = el;
        requestAnimationFrame(() => el.classList.add("visible"));
    }

    function setPlace(text) {
        const el = document.getElementById("home-place-text");
        if (el) {
            el.textContent = text;
        }
    }

    function closeOverlay() {
        const el = state.overlay;
        if (!el) {
            return;
        }
        state.overlay = null;
        el.classList.remove("visible");
        setTimeout(() => el.remove(), 450);
        stopOrbit();
    }

    /* ---------- loading ---------- */

    async function findCopcTile(summit) {
        const [lon, lat] = proj4("EPSG:2056", "EPSG:4326", [summit.e, summit.n]);
        const d = 0.0003;
        const url =
            `${CONFIG.STAC_ROOT}/search?collections=${CONFIG.COLLECTION}` +
            `&bbox=${lon - d},${lat - d},${lon + d},${lat + d}&limit=20`;
        const response = await fetch(url);
        if (!response.ok) {
            throw new Error(`STAC ${response.status}`);
        }
        const json = await response.json();
        const id = kmId(summit);
        return (json.features || []).find(tile =>
            swissKmTileId(tile) === id && tileSourceRank(tile) === 0
        ) || null;
    }

    async function waitForPointCloud(ms) {
        const t0 = performance.now();
        while (!currentPointCloud && performance.now() - t0 < ms) {
            await sleep(150);
        }
        return currentPointCloud;
    }

    async function loadSummit(summit, tile) {
        const [lon, lat] = proj4("EPSG:2056", "EPSG:4326", [summit.e, summit.n]);

        // Load the summit tile straight away; the full tile list for
        // the map view is fetched afterwards so it does not delay the
        // first points.
        map.setView([lat, lon], 15);
        currentTiles = [tile];
        renderTiles();
        selectTile(tile, 0);

        const pointcloud = await waitForPointCloud(30000);
        if (!pointcloud) {
            throw new Error("Point cloud did not load");
        }

        const selector = getEl("color-mode");
        if (selector) {
            selector.value = "swissimage";
        }
        applyColorMode(pointcloud, "swissimage");

        state.summit = summit;
        const year = (String(tile.id).match(/_(\d{4})_/) || [])[1];
        setPlace(
            `${summit.name} · ${summit.h} m · ${summit.ct} · tile ${kmId(summit)}` +
            (year ? ` · ${year}` : "")
        );
        startOrbit(pointcloud, summit);

        // Fill the tile list for the map view in the background and
        // keep the loaded tile highlighted.
        findTilesFromMap().then(() => {
            if (currentPointCloud !== pointcloud) {
                return;
            }
            const index = currentTiles.findIndex(t => t.id === tile.id);
            if (index >= 0) {
                selectTile(currentTiles[index], index);
            }
        }).catch(error => console.warn("Home: tile list", error));
    }

    async function nextSummit() {
        if (state.busy) {
            return;
        }
        state.busy = true;
        stopOrbit();

        try {
            if (currentPointCloud && typeof clearAllPointClouds === "function") {
                clearAllPointClouds();
            }

            for (let tries = 0; tries < state.order.length; tries++) {
                const summit = state.order[state.cursor % state.order.length];
                state.cursor++;
                if (state.summit && summit.name === state.summit.name && state.order.length > 1) {
                    continue;
                }
                setPlace(`Loading ${summit.name}…`);
                let tile = null;
                try {
                    tile = await findCopcTile(summit);
                } catch (error) {
                    console.warn("Home: STAC search failed", error);
                }
                if (!tile) {
                    continue;   // no COPC tile yet for this summit
                }
                await loadSummit(summit, tile);
                return;
            }
            setPlace("No summit tile could be loaded. Use Find tiles on the map.");
        } catch (error) {
            console.warn("Home screen:", error);
            setPlace("The summit tile could not be loaded. Use Find tiles on the map.");
        } finally {
            state.busy = false;
        }
    }

    /* ---------- orbit animation ---------- */

    function worldBox(pointcloud) {
        const box = (pointcloud.boundingBox || pointcloud.pcoGeometry?.boundingBox).clone();
        pointcloud.updateMatrixWorld(true);
        return box.applyMatrix4(pointcloud.matrixWorld);
    }

    function startOrbit(pointcloud, summit) {
        stopOrbit();
        if (!viewer || !pointcloud) {
            return;
        }

        const box = worldBox(pointcloud);
        const min = box.min;
        const max = box.max;
        const cx = (min.x + max.x) / 2;
        const cy = (min.y + max.y) / 2;
        const span = Math.max(max.x - min.x, max.y - min.y, 500);
        const relief = Math.max(max.z - min.z, 100);

        // Aim between tile centre and summit so the peak stays in frame.
        const sx = summit.e;   // swisstopo clouds load in LV95 world coordinates
        const sy = summit.n;
        const tx = cx * 0.7 + sx * 0.3;
        const ty = cy * 0.7 + sy * 0.3;
        const tz = min.z + relief * 0.35;

        const radius = span * 1.25;
        const height = tz + span * 0.6;
        const view = viewer.scene.view;
        const target = new THREE.Vector3(tx, ty, tz);
        const start = performance.now();
        const phase = Math.atan2(cy - sy, cx - sx) + Math.PI;   // start looking at the summit face

        const orbit = { raf: 0, stop: null };

        function frame(now) {
            const a = phase + ((now - start) / 1000) * (2 * Math.PI / ORBIT_SECONDS);
            view.position.set(
                tx + Math.cos(a) * radius,
                ty + Math.sin(a) * radius,
                height
            );
            view.lookAt(target);
            orbit.raf = requestAnimationFrame(frame);
        }

        const area = document.getElementById("potree_render_area") || viewer.renderArea;
        const interrupt = () => stopOrbit();
        ["pointerdown", "wheel", "touchstart"].forEach(type =>
            area?.addEventListener(type, interrupt, { passive: true, once: true })
        );
        orbit.stop = () => {
            cancelAnimationFrame(orbit.raf);
            ["pointerdown", "wheel", "touchstart"].forEach(type =>
                area?.removeEventListener(type, interrupt)
            );
        };

        orbit.raf = requestAnimationFrame(frame);
        state.orbit = orbit;
    }

    function stopOrbit() {
        if (state.orbit) {
            state.orbit.stop();
            state.orbit = null;
        }
    }

    /* ---------- start ---------- */

    function start() {
        const params = new URLSearchParams(location.search);
        if (params.get("home") === "0") {
            return;
        }
        if (typeof viewer === "undefined" || !viewer || typeof map === "undefined" || !map) {
            return;
        }
        state.order = shuffle(SUMMITS);
        buildOverlay();
        nextSummit();
    }

    window.swissHome = {
        summits: SUMMITS,
        next: nextSummit,
        close: closeOverlay,
        stopOrbit
    };

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", () => setTimeout(start, 0));
    } else {
        setTimeout(start, 0);
    }
})();
