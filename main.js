import * as THREE from "three";
import { SparkRenderer, SplatMesh, SplatEdit, SplatEditSdf, SplatEditSdfType, SplatEditRgbaBlendMode, dyno } from "@sparkjsdev/spark";

/* ------------------------------------------------------------------ *
 *  Setup
 * ------------------------------------------------------------------ */
const params = new URLSearchParams(location.search);
const AUTHOR = params.has("author");
let preview = false; // author page: showing the visitor view
const $ = (id) => document.getElementById(id);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const STORE_KEY = "china26-path-v2";

async function fetchJSON(url, fallback) {
  try {
    const r = await fetch(url, { cache: "no-store" });
    if (!r.ok) return fallback;
    return await r.json();
  } catch {
    return fallback;
  }
}

const cfg = await fetchJSON("./config.json", {});
let SPLAT_URL = params.get("splat") || cfg.splat || "scene.sog";
// Testing on your own computer: use the splat file in the site folder instead of downloading it from R2 every time (add ?remote to force R2)
if (/^(localhost|127\.0\.0\.1)$/.test(location.hostname) && /^https?:/.test(SPLAT_URL) && !params.has("remote")) {
  const local = "./" + decodeURIComponent(SPLAT_URL.split("?")[0].split("/").pop());
  try {
    const r = await fetch(local, { method: "HEAD", cache: "no-store" });
    if (r.ok && +(r.headers.get("content-length") || 1) > 1e6) SPLAT_URL = local;
  } catch {}
}
// the splat file this page is showing (e.g. house-merged-i.spz); erasing saves to this file, not to whatever config.json names
const splatName = () => decodeURIComponent(String(SPLAT_URL).split("?")[0].split("/").pop());
$("title").textContent = cfg.title || "";
document.title = cfg.title || "Fly-through";

// Candidate orientations (degrees, XYZ euler). Splats trained from COLMAP-style
// data usually come out upside-down; press O in author mode to cycle.
const ORIENTATIONS = [
  [0, 0, 0],
  [180, 0, 0],
  [90, 0, 0],
  [-90, 0, 0],
  [0, 0, 180],
  [0, 180, 0],
].map(([x, y, z]) =>
  new THREE.Quaternion().setFromEuler(
    new THREE.Euler(THREE.MathUtils.degToRad(x), THREE.MathUtils.degToRad(y), THREE.MathUtils.degToRad(z), "XYZ")
  )
);

/* ------------------------------------------------------------------ *
 *  Path data  { orientation, duration, waypoints:[{p:[x,y,z], q:[x,y,z,w]}] }
 * ------------------------------------------------------------------ */
let pathData = null;
// path.json is the source of truth. In author mode, edits are also kept as a draft in this browser so a refresh doesn't lose them,
// but a draft is only used while it still builds on the current path.json; replace path.json and the stale draft is dropped.
const fileJSON = await fetchJSON("./path.json", null);
let fileSig = fileJSON ? JSON.stringify(fileJSON) : "";
if (AUTHOR) {
  try {
    if (localStorage.getItem(STORE_KEY + ":base") === fileSig) pathData = JSON.parse(localStorage.getItem(STORE_KEY) || "null");
  } catch {}
}
if (!pathData) pathData = fileJSON;
if (!pathData) pathData = { orientation: cfg.orientation ?? 3, duration: cfg.duration ?? 90, waypoints: [] };
delete pathData.erase; // erase marks are not stored in path.json (they live in erase.json and are baked into the splat)
pathData.waypoints ??= [];
pathData.duration ??= cfg.duration ?? 90;
pathData.orientation ??= cfg.orientation ?? 3;

// undo / redo history (author mode): snapshots of the path after every change
const hist = { stack: [], i: -1 };
const snap = () => JSON.stringify({ o: pathData.orientation, w: pathData.waypoints, d: pathData.duration });
function record() {
  const s = snap();
  if (hist.stack[hist.i] === s) return;
  hist.stack.length = hist.i + 1;
  hist.stack.push(s);
  if (hist.stack.length > 200) hist.stack.shift();
  hist.i = hist.stack.length - 1;
}
function persist() {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(pathData));
    localStorage.setItem(STORE_KEY + ":base", fileSig);
  } catch {}
  scheduleDiskSave();
}
// Author on your own computer: every change is also written straight to path.json in the site folder (by serve.mjs), so there is no
// Export step. The server only writes if path.json on disk is still the version this page was built from, so an old tab can't overwrite it.
const IS_LOCAL = /^(localhost|127\.0\.0\.1)$/.test(location.hostname);
let diskTimer = 0, diskOK = true, diskNote = "";
function scheduleDiskSave() {
  if (!AUTHOR || !IS_LOCAL || !diskOK) return;
  clearTimeout(diskTimer);
  diskTimer = setTimeout(diskSave, 600);
}
async function diskSave() {
  try {
    const r = await fetch("/__path", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ base: fileSig, data: pathData }) });
    if (r.status === 409) {
      diskOK = false;
      return hudFlash("path.json on disk is different from this page · reload (Ctrl+Shift+R) before editing · auto-save paused");
    }
    if (!r.ok) throw new Error(r.status);
    fileSig = JSON.stringify(JSON.parse(JSON.stringify(pathData)));
    try { localStorage.setItem(STORE_KEY + ":base", fileSig); } catch {}
    if (!diskNote) { diskNote = "1"; hudFlash("Auto-saving to path.json"); }
  } catch {
    diskOK = false;
    hudFlash("Auto-save needs the updated server · close and re-run start-author.bat");
  }
}
function save() {
  if (!AUTHOR) return;
  record();
  persist();
}
function stepHistory(dir) {
  const j = hist.i + dir;
  if (j < 0 || j >= hist.stack.length) return hudFlash(dir < 0 ? "Nothing to undo" : "Nothing to redo");
  hist.i = j;
  const st = JSON.parse(hist.stack[j]);
  const orientChanged = st.o !== pathData.orientation;
  pathData.orientation = st.o;
  pathData.waypoints = st.w;
  if (st.d) pathData.duration = st.d;
  if (orientChanged) mesh.quaternion.copy(ORIENTATIONS[st.o]);
  selected = Math.min(selected, st.w.length - 1);
  persist();
  rebuildPath();
  if (orientChanged) buildFloor();
  if (!curve && mode === "tour") setMode("free");
  hudFlash((dir < 0 ? "Undo" : "Redo") + " · " + st.w.length + " chapter" + (st.w.length === 1 ? "" : "s"));
}
if (AUTHOR) record();

/* ------------------------------------------------------------------ *
 *  Three + Spark
 * ------------------------------------------------------------------ */
const renderer = new THREE.WebGLRenderer({ antialias: false, powerPreference: "high-performance" });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
document.body.prepend(renderer.domElement);
const canvas = renderer.domElement;
// The canvas fills the screen through CSS (position:fixed; inset:0). Its drawing buffer follows that box, not window.innerHeight,
// which on iPhone Safari is shorter than the fixed-position area while the toolbars are showing and left a black band at the bottom.
const fitCanvas = () => {
  const w = canvas.clientWidth || window.innerWidth, h = canvas.clientHeight || window.innerHeight;
  renderer.setSize(w, h, false);
  camera.aspect = w / h; camera.updateProjectionMatrix();
};
renderer.setSize(canvas.clientWidth || window.innerWidth, canvas.clientHeight || window.innerHeight, false);
renderer.autoClear = false;

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(70, window.innerWidth / window.innerHeight, 0.01, 1000);
scene.add(camera);
const spark = new SparkRenderer({
  renderer,
  ...(cfg.lodSplatCount ? { lodSplatCount: cfg.lodSplatCount } : {}),
});
scene.add(spark);

/* Remember the splat on the visitor's device. A small service worker (sw.js) keeps the big file in the browser's Cache
   Storage after the first download, so later visits load it from the device instead of the network. Only on https
   (service workers need it) and never in author mode, where the file changes while you work. Add ?nocache to skip it. */
async function enableSplatCache() {
  if (AUTHOR || params.has("nocache") || !("serviceWorker" in navigator) || location.protocol !== "https:") return;
  try {
    await navigator.serviceWorker.register("./sw.js");
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) {
      // first visit: give the worker a moment to take over this page so the download below goes through it
      await Promise.race([
        new Promise((r) => navigator.serviceWorker.addEventListener("controllerchange", r, { once: true })),
        new Promise((r) => setTimeout(r, 2500)),
      ]);
    }
    navigator.storage?.persist?.();
  } catch (e) {
    console.warn("splat cache unavailable", e);
  }
}
// never let the saving step hold up the page: if it is not ready within 4 seconds, load the splat the normal way
await Promise.race([enableSplatCache(), new Promise((r) => setTimeout(r, 4000))]);

const mesh = new SplatMesh({
  url: SPLAT_URL,
  lod: params.has("nolod") ? false : cfg.lod ?? false,
  onProgress: (e) => {
    if (e && e.total) {
      const p = Math.round((e.loaded / e.total) * 100);
      $("pct").textContent = p + "%";
      $("bar").style.width = p + "%";
    } else if (e && e.loaded) {
      $("pct").textContent = (e.loaded / 1048576).toFixed(0) + " MB";
    }
  },
});
mesh.quaternion.copy(ORIENTATIONS[pathData.orientation] ?? ORIENTATIONS[0]);
scene.add(mesh);

try {
  await mesh.initialized;
} catch (err) {
  $("pct").textContent = "Couldn't load " + SPLAT_URL;
  console.error(err);
  throw err;
}

window.__mesh = mesh; // author tools
/* Scene scale: robust (percentile) bounds so stray floaters don't skew it. */
let diag = 10;
let center = new THREE.Vector3();
try {
  const xs = [], ys = [], zs = [];
  const stride = Math.max(1, Math.floor(mesh.numSplats / 60000));
  mesh.forEachSplat((i, c, s, q, o) => {
    if (i % stride === 0 && o > 0.3) {
      xs.push(c.x);
      ys.push(c.y);
      zs.push(c.z);
    }
  });
  const pct = (a, f) => {
    a.sort((p, q) => p - q);
    return a[Math.floor(f * (a.length - 1))];
  };
  const lo = new THREE.Vector3(pct(xs, 0.05), pct(ys, 0.05), pct(zs, 0.05));
  const hi = new THREE.Vector3(pct(xs, 0.95), pct(ys, 0.95), pct(zs, 0.95));
  const mid = new THREE.Vector3(pct(xs, 0.5), pct(ys, 0.5), pct(zs, 0.5));
  diag = hi.sub(lo).length() || 10;
  center = mid.applyQuaternion(mesh.quaternion);
} catch (e) {
  console.warn("bounds failed", e);
}
camera.near = Math.max(diag * 0.0003, 0.001);
camera.far = diag * 20;
camera.updateProjectionMatrix();

/* ------------------------------------------------------------------ *
 *  Reveal: on a visitor's first load the house appears as a sparse skeleton of dots that washes outward from where
 *  the tour starts, then a second wave fills it in. Plays once, then the effect is removed so the scene runs at full speed.
 *  Settings are the ones chosen in reveal.html (reveal mode, "Dots, then fill in"). Skipped in author mode or with ?noreveal.
 * ------------------------------------------------------------------ */
const REVEAL = {
  on: (!AUTHOR || params.has("tune")) && !params.has("noreveal"),
  seconds: 10, skipStart: 0.15, radiusPct: 10, softness: 1.5, noise: 0.6,
  dotSpacing: 3.5, dotSize: 0.45, fillDelay: 0.1, glow: 2.5, glowColor: "#f5af00",
  tourAt: 0.2,    // the tour starts when the reveal is this far through (0-1)
  state: "idle", t: 0,   // idle -> playing -> done
};
let revealU = null;
let attachReveal = null;
window.__reveal = REVEAL;   // debug hook
const TUNE_KEY = "china26-reveal-tune";
if (params.has("tune")) {   // ?tune remembers the slider values, so Replay (a reload) uses them
  try { const t = JSON.parse(localStorage.getItem(TUNE_KEY) || "{}"); if (t.tourAt >= 0 && t.tourAt <= 1) REVEAL.tourAt = t.tourAt; if (t.seconds > 0) REVEAL.seconds = t.seconds; } catch {}
}
if (REVEAL.on) {
  const U = {
    now: dyno.dynoFloat(-1), speed: dyno.dynoFloat(1 / REVEAL.seconds), R: dyno.dynoFloat(1), band: dyno.dynoFloat(1),
    jitter: dyno.dynoFloat(1), head: dyno.dynoFloat(REVEAL.skipStart), glowAmt: dyno.dynoFloat(REVEAL.glow),
    glow: dyno.dynoVec3(new THREE.Vector3()), dotKeep: dyno.dynoFloat(1 / REVEAL.dotSpacing),
    dotSz: dyno.dynoFloat(0.002 * REVEAL.dotSize), fillStart: dyno.dynoFloat(Math.min(0.9, REVEAL.fillDelay)),
    cam: dyno.dynoVec3(new THREE.Vector3()), p0: dyno.dynoVec4(new THREE.Vector4(0, 0, 0, 0)),
  };
  { const g = new THREE.Color(REVEAL.glowColor); U.glow.value.set(g.r, g.g, g.b); }
  revealU = U;
  const revealShader = new dyno.Dyno({
    inTypes: { gsplat: dyno.Gsplat, now: "float", speed: "float", R: "float", band: "float", jitter: "float", head: "float",
               glowAmt: "float", glow: "vec3", dotKeep: "float", dotSz: "float", fillStart: "float", cam: "vec3", p0: "vec4" },
    outTypes: { gsplat: dyno.Gsplat },
    globals: () => [dyno.unindent(`
      float hash13(vec3 p) {
        p = fract(p * 0.1031);
        p += dot(p, p.zyx + 31.32);
        return fract((p.x + p.y) * p.z);
      }
    `)],
    statements: ({ inputs, outputs }) => dyno.unindentLines(`
      ${outputs.gsplat} = ${inputs.gsplat};
      vec3 c = ${inputs.gsplat}.center;
      float n = hash13(c * 4.0);
      float a = clamp((${inputs.now} - ${inputs.p0}.w) * ${inputs.speed} + ${inputs.head}, 0.0, 1.0);
      float aD = clamp(a / max(1.0 - ${inputs.fillStart}, 0.01), 0.0, 1.0);                          // dots wave
      float aF = clamp((a - ${inputs.fillStart}) / max(1.0 - ${inputs.fillStart}, 0.01), 0.0, 1.0);  // fill wave, starts a little later
      float eD = aD * aD * (3.0 - 2.0 * aD);
      float eF = aF * aF * (3.0 - 2.0 * aF);
      float fD = eD * (${inputs.R} + ${inputs.band});
      float fF = eF * (${inputs.R} + ${inputs.band});
      float dd = distance(c, ${inputs.p0}.xyz) + n * ${inputs.jitter};
      float h = smoothstep(fD - ${inputs.band}, fD, dd);
      float hF = smoothstep(fF - ${inputs.band}, fF, dd);
      h = h * h * (3.0 - 2.0 * h);
      float hFs = hF * hF * (3.0 - 2.0 * hF);
      if (h >= 0.995) {
        ${outputs.gsplat}.scales = vec3(0.0);
        ${outputs.gsplat}.rgba.a = 0.0;
      } else {
        float k = 1.0 - h;
        vec3 s0 = ${inputs.gsplat}.scales;
        float a0 = ${inputs.gsplat}.rgba.a;
        float isDot = step(hash13(c * 13.7 + 3.1), ${inputs.dotKeep});
        float fillT = 1.0 - hFs;                                                   // 0 = still a dot, 1 = filled in
        float dotA = smoothstep(0.05, 0.3, a0) * k * isDot;
        ${outputs.gsplat}.rgba.a = mix(dotA, a0, fillT);
        // grow the short axes first and the long axis last, so a splat goes dot -> disc -> full shape and never looks like a stick
        float mx = max(max(s0.x, s0.y), s0.z);
        float mn = min(min(s0.x, s0.y), s0.z);
        float tEarly = smoothstep(0.0, 0.6, fillT);
        float tMid   = smoothstep(0.2, 0.8, fillT);
        float tLate  = smoothstep(0.45, 1.0, fillT);
        vec3 tt = vec3(s0.x >= mx ? tLate : (s0.x <= mn ? tEarly : tMid),
                       s0.y >= mx ? tLate : (s0.y <= mn ? tEarly : tMid),
                       s0.z >= mx ? tLate : (s0.z <= mn ? tEarly : tMid));
        float dsz = ${inputs.dotSz} * distance(c, ${inputs.cam});                 // dots stay one size on screen, near or far
        ${outputs.gsplat}.scales = mix(vec3(dsz), s0, tt);
        ${outputs.gsplat}.rgba.rgb += ${inputs.glow} * (h * (1.0 - h) * 4.0 * ${inputs.glowAmt});
      }
    `),
  });
  // attach straight away, with the clock parked before zero, so the house starts hidden (no flash of the full scene)
  attachReveal = () => {
    mesh.objectModifier = dyno.dynoBlock({ gsplat: dyno.Gsplat }, { gsplat: dyno.Gsplat }, ({ gsplat }) => ({
      gsplat: revealShader.apply({ gsplat, ...U }).gsplat,
    }));
    mesh.updateGenerator();
  };
  attachReveal();
}
const _revQinv = new THREE.Quaternion();
// start the tour (once), unless the visitor already took over: picked a chapter, pressed play, or is exploring freely
// play the reveal again from the start (R): the house hides, then the dots wave runs from where the visitor now stands
function revealRestart() {
  if (!REVEAL.on || !revealU || !attachReveal) return false;
  revealU.now.value = -1;
  attachReveal();
  REVEAL.state = "idle"; REVEAL.t = 0;
  REVEAL.holdTour = true; REVEAL.startU = tourU;
  return true;
}
function revealStartTour() {
  if (!REVEAL.holdTour) return;
  REVEAL.holdTour = false;
  if (mode === "tour" && !playing && tourU === REVEAL.startU) {
    playing = true;
    $("playBtn").textContent = "❚❚";
  }
}
function revealTick(dt) {
  if (!REVEAL.on || REVEAL.state === "done" || !revealU) return;
  const U = revealU;
  if (REVEAL.state === "idle") {
    if (!$("loader").classList.contains("done")) return;      // wait until the page is ready, then start from where the visitor is
    _revQinv.copy(mesh.quaternion).invert();
    const o = camera.position.clone().applyQuaternion(_revQinv);
    U.p0.value.set(o.x, o.y, o.z, 0);
    U.cam.value.copy(o);
    const unit = diag;
    const radius = unit * REVEAL.radiusPct / 100;
    U.R.value = (camera.position.distanceTo(center) + unit * 0.62) * 1.1;     // far enough to reach every corner of the house
    U.band.value = radius * REVEAL.softness;
    U.jitter.value = radius * REVEAL.noise;
    REVEAL.state = "playing"; REVEAL.t = 0;
  }
  REVEAL.t += Math.max(0, Math.min(dt, 0.05));          // capped, so a long stall (first-time shader build) can't skip the reveal
  U.now.value = REVEAL.t;
  { _revQinv.copy(mesh.quaternion).invert(); U.cam.value.copy(camera.position).applyQuaternion(_revQinv); }   // dot size follows the camera
  if (REVEAL.t >= REVEAL.seconds * REVEAL.tourAt) revealStartTour();   // the tour begins while the last of the house is still filling in
  if (REVEAL.t < REVEAL.seconds + 0.3) { mesh.updateVersion(); return; }
  // finished: remove the effect so the scene runs at full speed (and any stray splat outside the reach shows up)
  mesh.objectModifier = undefined;
  mesh.updateGenerator();
  REVEAL.state = "done";
  revealStartTour();
}

/* ------------------------------------------------------------------ *
 *  Ground: heightfield built from the splats so you can't fly under the floor
 * ------------------------------------------------------------------ */
const GROUND = { on: true };
let floorGrid = null;
let clearance = 0.3;

function buildFloor() {
  try {
    const stride = Math.max(1, Math.floor(mesh.numSplats / 250000));
    const cs = Math.max(diag * 0.012, 0.05);
    clearance = Math.max(diag * 0.02, 0.15);
    const cells = new Map();
    const v = new THREE.Vector3();
    mesh.forEachSplat((i, c, s, q, o) => {
      if (i % stride !== 0 || o < 0.3) return;
      v.copy(c).applyQuaternion(mesh.quaternion);
      const key = Math.floor(v.x / cs) + "," + Math.floor(v.z / cs);
      let a = cells.get(key);
      if (!a) cells.set(key, (a = []));
      a.push(v.y);
    });
    // per-cell floor = low percentile of heights; ignore sparse cells (floaters)
    let i0 = Infinity, i1 = -Infinity, j0 = Infinity, j1 = -Infinity;
    const floors = new Map();
    for (const [key, a] of cells) {
      if (a.length < 6) continue;
      a.sort((p, q) => p - q);
      const [ix, iz] = key.split(",").map(Number);
      floors.set(key, a[Math.floor(0.12 * (a.length - 1))]);
      i0 = Math.min(i0, ix); i1 = Math.max(i1, ix);
      j0 = Math.min(j0, iz); j1 = Math.max(j1, iz);
    }
    if (!floors.size) return;
    const w = Math.min(i1 - i0 + 1, 1500), h = Math.min(j1 - j0 + 1, 1500);
    const vals = [...floors.values()].sort((p, q) => p - q);
    const globalFloor = vals[Math.floor(0.2 * (vals.length - 1))];
    const data = new Float32Array(w * h).fill(NaN);
    for (const [key, f] of floors) {
      const [ix, iz] = key.split(",").map(Number);
      const x = ix - i0, z = iz - j0;
      if (x >= 0 && x < w && z >= 0 && z < h) data[z * w + x] = f;
    }
    // fill holes from nearby cells, else the global floor
    const filled = new Float32Array(data);
    for (let z = 0; z < h; z++) {
      for (let x = 0; x < w; x++) {
        if (!Number.isNaN(data[z * w + x])) continue;
        let sum = 0, cnt = 0;
        for (let dz = -3; dz <= 3; dz++) {
          for (let dx = -3; dx <= 3; dx++) {
            const xx = x + dx, zz = z + dz;
            if (xx < 0 || zz < 0 || xx >= w || zz >= h) continue;
            const f = data[zz * w + xx];
            if (!Number.isNaN(f)) { sum += f; cnt++; }
          }
        }
        filled[z * w + x] = cnt ? sum / cnt : globalFloor;
      }
    }
    // light smoothing so the camera glides over bumps
    const smooth = new Float32Array(filled.length);
    for (let z = 0; z < h; z++) {
      for (let x = 0; x < w; x++) {
        let sum = 0, cnt = 0;
        for (let dz = -1; dz <= 1; dz++) {
          for (let dx = -1; dx <= 1; dx++) {
            const xx = x + dx, zz = z + dz;
            if (xx < 0 || zz < 0 || xx >= w || zz >= h) continue;
            sum += filled[zz * w + xx]; cnt++;
          }
        }
        smooth[z * w + x] = sum / cnt;
      }
    }
    floorGrid = { cs, i0, j0, w, h, data: smooth, globalFloor };
  } catch (e) {
    console.warn("floor build failed", e);
    floorGrid = null;
  }
}

/* ------------------------------------------------------------------ *
 *  Walls: a top-down map of where the splats are dense at head height, so free roam slides along walls instead of passing through
 * ------------------------------------------------------------------ */
const WALLS = { on: false, // wall collision is switched off for now (set on: true here, and unhide #colBtn / the B key below, to bring it back)
  radius: 0.15, minDy: 0.35, maxDy: 1.9, cell: 0.1, need: 3, carve: 1.3,
  // doorways to keep open: [x, z, radius] in world metres (the x / z shown in the author HUD)
  openings: [[6.1, 2.0, 1.2]] };
let wallGrid = null;
function buildWalls() {
  wallGrid = null;
  if (!floorGrid) return;
  try {
    const cs = WALLS.cell, stride = Math.max(1, Math.floor(mesh.numSplats / 600000));
    const counts = new Map();
    const v = new THREE.Vector3();
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    mesh.forEachSplat((i, c, sc, q, o) => {
      if (i % stride !== 0 || o < 0.35) return;
      v.copy(c).applyQuaternion(mesh.quaternion);
      const dy = v.y - floorAt(v.x, v.z);
      if (dy < WALLS.minDy || dy > WALLS.maxDy) return;
      const ix = Math.floor(v.x / cs), iz = Math.floor(v.z / cs), key = ix + "," + iz;
      counts.set(key, (counts.get(key) || 0) + 1);
      minX = Math.min(minX, ix); maxX = Math.max(maxX, ix); minZ = Math.min(minZ, iz); maxZ = Math.max(maxZ, iz);
    });
    if (!counts.size) return;
    const w = maxX - minX + 1, h = maxZ - minZ + 1;
    if (w * h > 6e6) return;
    const solid = new Uint8Array(w * h);
    for (const [key, n] of counts) {
      if (n < WALLS.need) continue;
      const [ix, iz] = key.split(",").map(Number);
      solid[(iz - minZ) * w + (ix - minX)] = 1;
    }
    // close small gaps: a cell is solid if any neighbour (3x3) is solid
    const out = new Uint8Array(w * h);
    for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
      if (!solid[j * w + i]) continue;
      for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
        const ii = i + di, jj = j + dj;
        if (ii >= 0 && jj >= 0 && ii < w && jj < h) out[jj * w + ii] = 1;
      }
    }
    wallGrid = { cs, i0: minX, j0: minZ, w, h, solid, free: null };
  } catch (e) {
    console.warn("wall build failed", e);
    wallGrid = null;
  }
}
function wallAt(x, z) {
  const g = wallGrid;
  if (!g) return false;
  const i = Math.floor(x / g.cs) - g.i0, j = Math.floor(z / g.cs) - g.j0;
  return i >= 0 && j >= 0 && i < g.w && j < g.h && g.solid[j * g.w + i] === 1 && !(g.free && g.free[j * g.w + i] === 1);
}
// keep the authored route walkable: doorways and halls along the tour path are never treated as walls
function carveRoute() {
  const g = wallGrid;
  if (!g || !curve) return;
  g.free = new Uint8Array(g.w * g.h);
  const r = Math.ceil(WALLS.carve / g.cs), p = new THREE.Vector3();
  for (let u = 0; u <= 1; u += 0.001) {
    curve.getPointAt(u, p);
    const ci = Math.floor(p.x / g.cs) - g.i0, cj = Math.floor(p.z / g.cs) - g.j0;
    for (let dj = -r; dj <= r; dj++) for (let di = -r; di <= r; di++) {
      if (di * di + dj * dj > r * r) continue;
      const i = ci + di, j = cj + dj;
      if (i >= 0 && j >= 0 && i < g.w && j < g.h) g.free[j * g.w + i] = 1;
    }
  }
  for (const [ox, oz, or] of WALLS.openings) {
    const rr = Math.ceil(or / g.cs), ci = Math.floor(ox / g.cs) - g.i0, cj = Math.floor(oz / g.cs) - g.j0;
    for (let dj = -rr; dj <= rr; dj++) for (let di = -rr; di <= rr; di++) {
      if (di * di + dj * dj > rr * rr) continue;
      const i = ci + di, j = cj + dj;
      if (i >= 0 && j >= 0 && i < g.w && j < g.h) g.free[j * g.w + i] = 1;
    }
  }
  g.carvedFor = curve;
}
// is a person of radius r standing at (x, z) inside a wall?
function segDist(px, pz, a, b) {
  const dx = b[0] - a[0], dz = b[1] - a[1], l2 = dx * dx + dz * dz;
  let t = l2 > 1e-9 ? ((px - a[0]) * dx + (pz - a[1]) * dz) / l2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  return Math.hypot(px - (a[0] + dx * t), pz - (a[1] + dz * t));
}
function inPoly(px, pz, p) {
  let c = false;
  for (let i = 0, j = p.length - 1; i < p.length; j = i++) {
    if (p[i][1] > pz !== p[j][1] > pz && px < ((p[j][0] - p[i][0]) * (pz - p[i][1])) / (p[j][1] - p[i][1]) + p[i][0]) c = !c;
  }
  return c;
}
// hand-drawn walls (author tool): open lines are thin barriers, closed shapes are solid surfaces
function manualBlocked(x, z, r) {
  const ws = pathData.collision && pathData.collision.walls;
  if (!ws) return false;
  const rr = r + 0.04;
  for (const w of ws) {
    const p = w.pts, n = p.length;
    if (!n) continue;
    if (n === 1) { if (Math.hypot(x - p[0][0], z - p[0][1]) < rr) return true; continue; }
    const m = w.closed && n >= 3 ? n : n - 1;
    for (let i = 0; i < m; i++) if (segDist(x, z, p[i], p[(i + 1) % n]) < rr) return true;
    if (w.closed && n >= 3 && inPoly(x, z, p)) return true;
  }
  return false;
}
function blockedAt(x, z, r = WALLS.radius) {
  if (manualBlocked(x, z, r)) return true;
  if (!wallGrid || (pathData.collision && pathData.collision.auto === false)) return false;
  if (wallAt(x, z)) return true;
  for (let k = 0; k < 8; k++) {
    const a = (k / 8) * Math.PI * 2;
    if (wallAt(x + Math.cos(a) * r, z + Math.sin(a) * r)) return true;
  }
  return false;
}
// move from (x0, z0) toward (x1, z1); if that is blocked, slide along the wall (try each axis on its own); never starts a move from inside a wall
function walkTo(p, x1, z1) {
  if (!WALLS.on) { p.x = x1; p.z = z1; return; }
  if (wallGrid && curve && wallGrid.carvedFor !== curve) carveRoute();
  if (!blockedAt(x1, z1)) { p.x = x1; p.z = z1; return; }
  if (blockedAt(p.x, p.z)) { p.x = x1; p.z = z1; return; } // already stuck inside something (a floater): let them move out
  if (!blockedAt(x1, p.z)) p.x = x1;
  else if (!blockedAt(p.x, z1)) p.z = z1;
}

function floorAt(x, z) {
  const g = floorGrid;
  if (!g) return -Infinity;
  const fx = x / g.cs - g.i0 - 0.5, fz = z / g.cs - g.j0 - 0.5;
  const x0 = Math.floor(fx), z0 = Math.floor(fz);
  const tx = fx - x0, tz = fz - z0;
  const at = (i, j) => (i < 0 || j < 0 || i >= g.w || j >= g.h ? g.globalFloor : g.data[j * g.w + i]);
  const a = at(x0, z0) * (1 - tx) + at(x0 + 1, z0) * tx;
  const b = at(x0, z0 + 1) * (1 - tx) + at(x0 + 1, z0 + 1) * tx;
  return a * (1 - tz) + b * tz;
}

buildFloor();
if (WALLS.on) buildWalls();
if (AUTHOR) window.__wall = (x, z) => ({ solid: wallAt(x, z), blocked: blockedAt(x, z), cells: wallGrid && wallGrid.solid.reduce((a, b) => a + b, 0) });

/* ------------------------------------------------------------------ *
 *  Camera state
 * ------------------------------------------------------------------ */
let mode = "free"; // "free" | "tour"
let yaw = 0,
  pitch = 0;
const euler = new THREE.Euler(0, 0, 0, "YXZ");
let speedMul = 1;
const baseSpeed = () => diag / 26; // units per second (default free-fly speed; scroll adjusts it)
const keys = new Set();
const vel = new THREE.Vector3();

function setCameraFromYawPitch() {
  euler.set(pitch, yaw, 0, "YXZ");
  camera.quaternion.setFromEuler(euler);
}
function syncYawPitchFromCamera() {
  euler.setFromQuaternion(camera.quaternion, "YXZ");
  yaw = euler.y;
  pitch = euler.x;
}

/* ------------------------------------------------------------------ *
 *  Path sampling
 * ------------------------------------------------------------------ */
let curve = null;
let wpU = []; // arc-length parameter of each waypoint (where it sits on the route)
let wpT = []; // timeline position of each waypoint, 0..1 (auto = wpU, or a custom w.t you dragged)
// timeline position -> position along the route (piecewise between waypoints, so each point lands on its own time)
let wpM = [], wpMI = [], wpIO = [], wpII = [], segB = []; // per point: speed leaving / arriving (route fraction per timeline fraction), influence leaving / arriving; per stretch: bezier control points
function buildTimeMap() {
  const n = wpT.length;
  wpM = []; wpMI = []; wpIO = []; wpII = []; segB = [];
  if (n < 2) return;
  const d = [];
  for (let i = 0; i < n - 1; i++) d.push((wpU[i + 1] - wpU[i]) / Math.max(wpT[i + 1] - wpT[i], 1e-6));
  wpM = new Array(n);
  wpM[0] = d[0];
  wpM[n - 1] = d[n - 2];
  for (let i = 1; i < n - 1; i++) wpM[i] = d[i - 1] * d[i] > 0 ? (d[i - 1] + d[i]) / 2 : 0;
  for (let i = 0; i < n - 1; i++) {
    if (d[i] === 0) { wpM[i] = wpM[i + 1] = 0; continue; }
    const a = wpM[i] / d[i], b = wpM[i + 1] / d[i], s = a * a + b * b;
    if (s > 9) { const k = 3 / Math.sqrt(s); wpM[i] = k * a * d[i]; wpM[i + 1] = k * b * d[i]; }
  }
  wpMI = wpM.slice();
  // what you set in the speed graph (like After Effects keyframes): v = speed at the point in m/s (vb: arriving side only),
  // io / ii = influence, how far along the neighbouring stretch the ease reaches (1/3 = the automatic smooth curve)
  const wps = pathData.waypoints, lenM = curve ? curve.getLength() : 0, durS = Math.max(pathData.duration, 1);
  wps.forEach((w, i) => {
    if (i >= n) return;
    if (lenM > 0) {
      if (w.v != null) wpM[i] = wpMI[i] = (w.v * durS) / lenM;
      if (w.vb != null) wpMI[i] = (w.vb * durS) / lenM;
    }
    wpIO[i] = clamp(w.io ?? 1 / 3, 0.02, 0.95);
    wpII[i] = clamp(w.ii ?? 1 / 3, 0.02, 0.95);
  });
  for (let j = 0; j < n - 1; j++) {
    const x0 = wpT[j], x3 = wpT[j + 1], h = x3 - x0, u0 = wpU[j], u3 = wpU[j + 1];
    let io = wpIO[j], ii = wpII[j + 1];
    if (io + ii > 0.98) { const k = 0.98 / (io + ii); io *= k; ii *= k; }
    const u1 = clamp(u0 + wpM[j] * io * h, u0, u3), u2 = clamp(u3 - wpMI[j + 1] * ii * h, u1, u3); // never runs backwards
    segB.push([x0, x0 + io * h, x3 - ii * h, x3, u0, u1, u2, u3, io, ii]);
  }
}
const bez3 = (a, b, c, d, t) => { const m = 1 - t; return m * m * m * a + 3 * m * m * t * b + 3 * m * t * t * c + t * t * t * d; };
// timeline position -> position along the route: a cubic bezier between neighbouring points whose handles are the speed and
// influence at each point, exactly like keyframe handles in After Effects' speed graph.
function tlToU(x) {
  const n = wpT.length;
  if (n < 2 || !segB.length) return x;
  x = clamp(x, 0, 1);
  let j = 0;
  while (j < n - 2 && x > wpT[j + 1]) j++;
  const b = segB[j];
  let lo = 0, hi = 1;
  for (let k = 0; k < 26; k++) {
    const mid = (lo + hi) / 2;
    if (bez3(b[0], b[1], b[2], b[3], mid) < x) lo = mid; else hi = mid;
  }
  return clamp(bez3(b[4], b[5], b[6], b[7], (lo + hi) / 2), 0, 1);
}
const T_GAP = 0.004;
let pathLine = null;
const overlay = new THREE.Scene(); // drawn after the splats, always on top
const markers = new THREE.Group();
overlay.add(markers);

let speedOn = false, speedDirty = true, speedLast = -1, speedDrag = null, speedHover = null, speedYMax = 0, gSel = new Set(); // gSel: points picked together in the graph
let editing = false; // author: point-editing mode (drag points, add on line)
let motionOn = false, motionBeforePreview = false; // author: Motion shows the path in the scene plus Auto-pace and Graphs
function setMotion(on) {
  motionOn = !!on;
  document.body.classList.toggle("motion", motionOn);
  const b = $("motionBtn"); if (b) b.classList.toggle("on", motionOn);
  if (motionOn) requestAnimationFrame(() => { if (speedOn) drawSpeed(); });
}
function pressMotion() { // Motion closes Erase / Merge first, like Edit does
  if (eraseOn) { editBeforeErase = false; setErase(false); setMotion(true); } else setMotion(!motionOn);
}
function setEditing(on) {
  editing = !!on;
  const b = $("editBtn");
  if (b) {
    b.textContent = "Edit"; // stays "Edit"; the gold active state shows it is on
    b.classList.toggle("on", editing);
  }
  document.body.classList.toggle("editing", editing);
  if (AUTHOR) { renderRuler(); renderLane(); }
  if (editing && AUTHOR && !preview && mode === "tour") setMode("free", false, true); // points can only be moved while flying freely
  if (!editing) { selectPoint(-1); gSel.clear(); }
}
let selected = -1; // index of the selected waypoint (author mode)

function disposeGroup(g) {
  while (g.children.length) {
    const m = g.children.pop();
    m.traverse((o) => {
      o.geometry?.dispose();
      o.material?.map?.dispose();
      o.material?.dispose();
    });
  }
}

function makeLabel(text, color) {
  const c = document.createElement("canvas");
  c.width = c.height = 96;
  const x = c.getContext("2d");
  x.font = "700 60px Geist, system-ui, sans-serif";
  x.textAlign = "center";
  x.textBaseline = "middle";
  x.lineWidth = 10;
  x.strokeStyle = "rgba(0,0,0,.85)";
  x.strokeText(text, 48, 52);
  x.fillStyle = color;
  x.fillText(text, 48, 52);
  const mat = new THREE.SpriteMaterial({ map: new THREE.CanvasTexture(c), depthTest: false, transparent: true });
  const sp = new THREE.Sprite(mat);
  sp.renderOrder = 1003;
  return sp;
}

// the "look" handle at the end of a point's direction line: drag it to aim the camera at that point
function makeHandle(sel) {
  const S = 96, c = document.createElement("canvas");
  c.width = c.height = S;
  const x = c.getContext("2d");
  x.beginPath();
  x.arc(S / 2, S / 2, S / 2 - 8, 0, Math.PI * 2);
  x.fillStyle = sel ? "rgba(92,200,255,.9)" : "rgba(255,255,255,.85)";
  x.fill();
  x.lineWidth = 8;
  x.strokeStyle = "#111";
  x.stroke();
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, depthTest: false, transparent: true }));
}
const LOOK_LEN = () => diag * 0.06;
const _lq = new THREE.Quaternion(), _lf = new THREE.Vector3(), _lt = new THREE.Vector3();
function lookTip(i, out) {
  const w = pathData.waypoints[i];
  _lf.set(0, 0, -1).applyQuaternion(_lq.set(...w.q));
  return out.set(...w.p).addScaledVector(_lf, LOOK_LEN());
}
// nearest look handle within ~18px of the pointer
function pickLook(e) {
  let best = -1, bestD = 18;
  pathData.waypoints.forEach((w, i) => {
    const sp = toScreen(lookTip(i, _lt));
    if (!sp) return;
    const d = Math.hypot(sp[0] - e.clientX, sp[1] - e.clientY);
    if (d < bestD) { bestD = d; best = i; }
  });
  return best;
}

function makeBall(num, colorHex, sel) {
  const S = 128, c = document.createElement("canvas");
  c.width = c.height = S;
  const x = c.getContext("2d");
  const hex = "#" + new THREE.Color(colorHex).getHexString();
  x.beginPath();
  x.arc(S / 2, S / 2, S / 2 - 6, 0, Math.PI * 2);
  x.fillStyle = "#111";
  x.fill();
  const g = x.createRadialGradient(S * 0.38, S * 0.35, S * 0.05, S / 2, S / 2, S / 2 - 10);
  g.addColorStop(0, "#ffffff");
  g.addColorStop(0.25, hex);
  g.addColorStop(1, hex);
  x.beginPath();
  x.arc(S / 2, S / 2, S / 2 - 12, 0, Math.PI * 2);
  x.fillStyle = g;
  x.fill();
  if (sel) {
    x.lineWidth = 6;
    x.strokeStyle = "#fff";
    x.stroke();
  }
  x.font = "800 " + (num > 9 ? 52 : 64) + "px Geist, system-ui, sans-serif";
  x.textAlign = "center";
  x.textBaseline = "middle";
  x.fillStyle = "#111";
  x.fillText(String(num), S / 2, S / 2 + 4);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, depthTest: false, transparent: true }));
  return sp;
}

let endEditing = false, tlU = 0; // edit-mode timeline: typing the end time, and where the playhead sits
const fmtT = (s) => Math.floor(s / 60) + ":" + String(Math.floor(s % 60)).padStart(2, "0");
// Jump the tour straight to a point on the timeline: no easing, no leftover look-around, so the view is the
// same one the editor shows for that point.
function snapTour(u) {
  tourTarget = tourU = u;
  lookYaw = lookPitch = 0;
  samplePathT(u, _p, _pq);
  camera.position.copy(_p);
  camera.quaternion.copy(_pq);
  $("slider").value = Math.round(u * 1000);
}
function jumpTo(i) {
  const wps = pathData.waypoints;
  if (!wps[i]) return;
  if (AUTHOR && wpT[i] != null) setPlayhead(wpT[i]);
  selectPoint(i);
  if (mode === "tour" && wpT[i] != null) {
    snapTour(wpT[i]);
    playing = false;
    $("playBtn").textContent = "▶";
  } else viewFrom(i);
}
// Which chapter the playhead is in: that one's dot lights up, the rest stay grey.
let chapterEls = [], nowIdx = -2;
let glide = null; // eased jump between chapters: {from,to,t,dur,last}
function updateNow(u) {
  let idx = -1;
  for (let k = 0; k < chapterEls.length; k++) if (chapterEls[k].u <= u + 0.002) idx = k;
  setNow(idx);
}
// Free roam: light up the chapter whose spot is nearest to where you are (with a little stickiness so it doesn't flicker on borders).
function updateNowFree(pos) {
  let best = -1, bd = Infinity, cur = Infinity;
  for (let k = 0; k < chapterEls.length; k++) {
    const p = chapterEls[k].p;
    if (!p) continue;
    const d = Math.hypot(pos.x - p[0], pos.y - p[1], pos.z - p[2]);
    if (k === nowIdx) cur = d;
    if (d < bd) { bd = d; best = k; }
  }
  if (best < 0) return;
  if (nowIdx >= 0 && best !== nowIdx && bd > cur * 0.85) return;
  setNow(best);
}
function setNow(idx) {
  if (idx === nowIdx) return;
  nowIdx = idx;
  chapterEls.forEach((c, k) => {
    c.row.classList.toggle("now", k === idx);
    c.mk.classList.toggle("now", k === idx);
  });
}
// Visitor playback bar: a hairline with a dot for each chapter. Chapters are moments, not ranges, so a chapter's name only
// appears while you are near its dot (or when you hover it) and fades away in between.
const vtl = { mk: [], playing: null, clock: "", fill: "", hover: false, timer: 0 };
// The bar rests as a thin progress line. It opens when the pointer goes under it (or you tap there) and rests again shortly after you leave.
function vtlWake(ms) {
  const el = $("vtl");
  el.classList.remove("min");
  clearTimeout(vtl.timer);
  if (!vtl.hover) vtl.timer = setTimeout(() => { if (!vtl.hover) el.classList.add("min"); }, ms); // rests after the delay whether playing or paused
}
let vtlSuppress = false; // a drag along the bar must not also count as a click
const LBL_HOLD = 1.5, LBL_FADE = 0.8, LBL_LEAD = 0.5; // the caption shows from LBL_LEAD s before a chapter, holds LBL_HOLD s after it, then fades over LBL_FADE s // seconds a name stays fully visible around its dot, then the time it takes to fade out
function buildVtl() {
  const box = $("vMarks"), dur = pathData.duration, n = chapterEls.length;
  box.innerHTML = "";
  vtl.mk = [];
  vtl.playing = null;
  vtl.clock = "";
  vtl.fill = "";
  vtl.cap = -1;
  vtl.capO = -1;
  vtlWake(3000); // open for a moment when the tour starts so people see the controls
  chapterEls.forEach((c, k) => {
    const el = document.createElement("button");
    el.className = "vmk" + (k === 0 ? " first" : "") + (k === n - 1 ? " last" : "");
    el.style.left = (c.u * 100).toFixed(3) + "%";
    el.setAttribute("aria-label", c.name + ", " + fmtT(c.u * dur));
    el.innerHTML = '<i></i><span class="lbl"><b></b><em></em></span>';
    el.querySelector("b").textContent = c.name;
    el.querySelector("em").textContent = fmtT(c.u * dur);
    el.addEventListener("click", () => { if (!vtlSuppress) c.go(); });
    box.appendChild(el);
    vtl.mk.push({ el, o: -1, done: null, on: null });
  });
  const head = document.createElement("div");
  head.id = "vHead";
  box.appendChild(head);
  vtl.head = head;
}
// Previous / next chapter (phone pager). Previous restarts the current chapter if you are more than 3 s into it, otherwise goes back one.
function vtlStep(dir) {
  if (mode !== "tour" || !chapterEls.length) return;
  const dur = pathData.duration;
  let a = -1;
  chapterEls.forEach((c, k) => { if (c.u <= tourU + 0.002) a = k; });
  const k = dir < 0 ? (a < 0 || (tourU - chapterEls[a].u) * dur > 3 ? Math.max(a, 0) : Math.max(a - 1, 0)) : Math.min(a + 1, chapterEls.length - 1);
  chapterEls[k].go();
}
// Time (0..1) under a screen x on the bar.
function vtlU(x) {
  const r = $("vLine").getBoundingClientRect();
  return Math.min(1, Math.max(0, (x - r.left - 7) / Math.max(1, r.width - 14)));
}
// Jump the tour to a time and keep playing if it was playing; dip to black for a big jump so it does not fly through the house.
function seekTo(u) {
  if (mode !== "tour") return;
  clearTimeout(seekTo.t);
  const veil = $("veil");
  if (Math.abs(u - tourU) < 0.03 || !veil || matchMedia("(prefers-reduced-motion: reduce)").matches) return snapTour(u);
  veil.style.transitionDuration = "0.22s";
  veil.style.opacity = "1";
  seekTo.t = setTimeout(() => {
    snapTour(u);
    veil.style.transitionDuration = "0.45s";
    veil.style.opacity = "0";
  }, 240);
}
function updateVtl(u) {
  if (!vtl.mk.length) return;
  const dur = pathData.duration;
  const fill = "calc(7px + (100% - 14px) * " + u.toFixed(4) + ")";
  if (fill !== vtl.fill) { vtl.fill = fill; $("vFill").style.width = fill; vtl.head.style.left = (u * 100).toFixed(3) + "%"; }
  let near = -1, nd = Infinity;
  chapterEls.forEach((c, k) => { const d = Math.abs(u - c.u) * dur; if (d < nd) { nd = d; near = k; } });
  vtl.mk.forEach((m, k) => {
    const o = k === near ? (nd <= LBL_HOLD ? 1 : nd >= LBL_HOLD + LBL_FADE ? 0 : 1 - (nd - LBL_HOLD) / LBL_FADE) : 0;
    const q = Math.round(o * 20) / 20;
    const on = q >= 0.5, done = chapterEls[k].u <= u + 0.002;
    if (on !== m.on) { m.on = on; m.el.classList.toggle("on", on); }
    if (done !== m.done) { m.done = done; m.el.classList.toggle("done", done); }
  });
  // big chapter caption above the bar: shows while you are at a chapter, then fades
  const sd = near < 0 ? 0 : (u - chapterEls[near].u) * dur; // seconds since the nearest chapter (negative = still approaching)
  const hq = near < 0 ? 0 : sd < 0 ? (sd >= -LBL_LEAD ? 1 : 0) : sd <= LBL_HOLD ? 1 : sd >= LBL_HOLD + LBL_FADE ? 0 : 1 - (sd - LBL_HOLD) / LBL_FADE;
  if (near >= 0 && hq > 0 && near !== vtl.cap) {
    vtl.cap = near;
    $("vCapNum").textContent = "CHAPTER " + (near + 1) + " OF " + chapterEls.length;
    $("vCapName").textContent = chapterEls[near].name;
  }
  const hr = Math.round(hq * 20) / 20;
  if (hr !== vtl.capO) { vtl.capO = hr; $("vCap").style.opacity = hr; }
  const t0 = fmtT(u * dur);
  if (t0 !== vtl.t0) { vtl.t0 = t0; $("vT0").textContent = t0; }
  if (vtl.t1 == null) { vtl.t1 = 1; $("vT1").textContent = fmtT(dur); }
  const clock = fmtT(u * dur) + " / " + fmtT(dur);
  if (clock !== vtl.clock) { vtl.clock = clock; $("vClock").textContent = clock; }
  if (playing !== vtl.playing) {
    vtlWake(vtl.playing === null ? 3000 : playing ? 1500 : 4000); // pausing opens the full bar for 4s, then it rests; playing again lets it rest after 1.5s
    vtl.playing = playing;
    $("vtl").classList.toggle("playing", playing);
    $("vPlay").setAttribute("aria-label", playing ? "Pause" : "Play");
  }
}
// Visitor view: only the points you gave a name become chapters, on the timeline and in a small menu.
function renderChapters() {
  const wps = pathData.waypoints, dur = pathData.duration;
  const named = curve ? wps.map((w, i) => ({ w, i })).filter((x) => x.w.name) : [];
  const btn = $("ptsBtn"), list = $("pts"), marks = $("marks");
  marks.innerHTML = "";
  list.innerHTML = "";
  $("vMarks").innerHTML = "";
  vtl.mk = [];
  chapterEls = [];
  nowIdx = -2;
  document.body.classList.toggle("chapters", named.length > 0);
  btn.hidden = named.length === 0;
  if (!named.length) {
    list.hidden = true;
    return;
  }
  named.forEach(({ w, i }, k) => {
    const u = wpT[i] ?? 0;
    const go = () => {
      // Exploring freely: stay in free roam. Dip to black, drop the camera at that chapter's view, fade back in.
      if (mode === "free") {
        clearTimeout(setMode.t);
        clearTimeout(go.t);
        const placeHere = () => {
          samplePathT(u, _p, _pq);
          camera.position.copy(_p);
          camera.quaternion.copy(_pq);
          vel.set(0, 0, 0);
          syncYawPitchFromCamera();
          if (chapterEls.length) updateNowFree(camera.position);
        };
        const v = $("veil");
        if (!v || matchMedia("(prefers-reduced-motion: reduce)").matches) return placeHere();
        v.style.transitionDuration = "0.22s";
        v.style.opacity = "1";
        go.t = setTimeout(() => {
          placeHere();
          v.style.transitionDuration = "0.45s";
          v.style.opacity = "0";
        }, 240);
        return;
      }
      // Dip to black, jump while the screen is dark, then fade back in: a cut would feel abrupt. (The Chapters list stays open.)
      const veil = $("veil");
      clearTimeout(go.t);
      playing = false; // picking a chapter pauses the tour at that spot
      $("playBtn").textContent = "▶";
      if (!veil || matchMedia("(prefers-reduced-motion: reduce)").matches) return snapTour(u);
      veil.style.transitionDuration = "0.22s";
      veil.style.opacity = "1";
      go.t = setTimeout(() => {
        snapTour(u);
        veil.style.transitionDuration = "0.45s";
        veil.style.opacity = "0";
      }, 240);
    };
    const mk = document.createElement("div");
    mk.className = "ch";
    mk.style.left = "calc(8px + (100% - 16px) * " + u + ")";
    mk.innerHTML = "<i></i><span></span>";
    mk.lastChild.textContent = w.name + " · " + fmtT(u * dur);
    mk.addEventListener("click", go);
    marks.appendChild(mk);
    const row = document.createElement("div");
    row.className = "pt";
    row.innerHTML = "<b>" + (k + 1) + "</b><span class=\"nm\"></span><em>" + fmtT(u * dur) + "</em>";
    row.querySelector(".nm").textContent = w.name;
    row.addEventListener("click", go);
    list.appendChild(row);
    chapterEls.push({ u, row, mk, p: w.p, go, name: w.name });
  });
  buildVtl();
}

/* ---- Edit-mode timeline: ruler with time ticks, lane of the stretches between chapters, playhead, and a typeable end time ---- */
const tlLeft = (u) => "calc(8px + (100% - 16px) * " + u + ")";
function setClock(now, end) {
  $("clkNow").textContent = now;
  if (!endEditing) $("clkEnd").textContent = fmtT(end);
}
function setPlayhead(u) {
  tlU = u;
  $("playhead").style.left = tlLeft(clamp(u, 0, 1));
}
function renderRuler() {
  if (!AUTHOR) return;
  const box = $("ticks"), w = Math.max($("track").clientWidth - 16, 1), dur = Math.max(pathData.duration, 1);
  box.innerHTML = "";
  if (!curve) return;
  const steps = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600];
  const step = steps.find((s) => (s / dur) * w >= 70) || 600;
  const minor = step / (step >= 10 ? 5 : step >= 2 ? 2 : 1);
  const frag = document.createDocumentFragment();
  for (let t = 0; t <= dur + 1e-6; t += minor) {
    const sp = document.createElement("span");
    const major = Math.abs(t / step - Math.round(t / step)) < 1e-6;
    sp.className = major ? "" : "mn";
    sp.style.left = tlLeft(t / dur);
    if (major) sp.textContent = fmtT(t);
    frag.appendChild(sp);
  }
  box.appendChild(frag);
}
function renderLane() { if (AUTHOR) setPlayhead(tlU); } // the lane is just a scrub area under the markers
// move the playhead to u (0..1): in the tour it scrubs the tour, while flying it puts the camera where the route is at that time
function scrubTo(u) {
  if (!curve) return;
  u = clamp(u, 0, 1);
  if (mode === "tour") { tourTarget = u; playing = false; $("playBtn").textContent = "▶"; }
  else { snapTour(u); syncYawPitchFromCamera(); vel.set(0, 0, 0); }
  setPlayhead(u);
}
function parseTime(s) {
  s = String(s).trim();
  if (!/^\d*\.?\d*(:\d*\.?\d*)?$/.test(s) || !/\d/.test(s)) return null;
  const p = s.split(":");
  const v = p.length === 2 ? (Number(p[0]) || 0) * 60 + (Number(p[1]) || 0) : Number(p[0]);
  return Number.isFinite(v) ? v : null;
}
// new video length: the last chapter moves to it, middle chapters keep their own seconds (squeezed only if they no longer fit)
function setEndTime(d) {
  const wps = pathData.waypoints, n = wps.length, dur = pathData.duration, GAP = 0.5;
  if (!curve || n < 2) return hudFlash("Add at least 2 chapters first");
  d = +clamp(d, Math.max(2, GAP * (n - 1)), 3600).toFixed(1);
  const S0 = wpT.map((x) => x * dur);
  pathData.duration = d;
  for (let j = 1; j < n - 1; j++) wps[j].t = +(Math.min(S0[j], d - GAP * (n - 1 - j)) / d).toFixed(4);
  save();
  rebuildPath();
  hudFlash("Video length " + fmtT(d));
}
function startEndEdit(host) {
  if (endEditing || !curve || !editing) return;
  endEditing = true;
  const inp = document.createElement("input");
  inp.type = "text"; inp.inputMode = "decimal"; inp.className = "tIn"; inp.maxLength = 6;
  const orig = fmtT(pathData.duration);
  inp.value = orig; inp.placeholder = "m:ss";
  host.textContent = "";
  host.appendChild(inp);
  inp.focus(); inp.select();
  let done = false;
  const finish = (commit) => {
    if (done) return;
    done = true;
    endEditing = false;
    const same = inp.value.trim() === orig; // untouched: leave the exact length alone
    const v = commit && !same ? parseTime(inp.value) : null;
    inp.remove();
    if (commit && !same && v == null && inp.value.trim()) hudFlash("Type a time like 1:45");
    if (v != null) setEndTime(v);
    $("clkEnd").textContent = fmtT(pathData.duration);
  };
  inp.addEventListener("input", () => { inp.value = inp.value.replace(/[^0-9:]/g, ""); }); // digits and a colon only
  inp.addEventListener("beforeinput", (e) => { if (e.data && /[^0-9:]/.test(e.data)) e.preventDefault(); });
  inp.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Enter") finish(true);
    else if (e.key === "Escape") finish(false);
  });
  inp.addEventListener("keyup", (e) => e.stopPropagation());
  inp.addEventListener("blur", () => finish(true));
  inp.addEventListener("click", (e) => e.stopPropagation());
  inp.addEventListener("pointerdown", (e) => e.stopPropagation());
}
if (AUTHOR) {
  for (const id of ["clkEnd"]) $(id).addEventListener("click", (e) => { if (!e.target.closest(".tIn")) startEndEdit($(id)); });
  // drag along the ruler or the lane to scrub, like an AE time ruler
  for (const id of ["ruler", "lane"]) {
    const el = $(id);
    const u = (x) => { const r = $("track").getBoundingClientRect(); return (x - r.left - 8) / Math.max(r.width - 16, 1); };
    let down = false;
    el.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      down = true;
      try { el.setPointerCapture(e.pointerId); } catch {}
      scrubTo(u(e.clientX));
    });
    el.addEventListener("pointermove", (e) => { if (down) scrubTo(u(e.clientX)); });
    const up = () => { down = false; };
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
  }
  window.addEventListener("resize", () => renderRuler());
  if (window.ResizeObserver) new ResizeObserver(() => renderRuler()).observe($("track"));
}

let lastRowClick = { i: -1, t: 0 };
function renderTimeline() {
  if (!AUTHOR || preview) return renderChapters();
  const wps = pathData.waypoints,
    n = wps.length,
    dur = pathData.duration;
  const marks = $("marks");
  marks.innerHTML = "";
  renderLane();
  renderRuler();
  const list = $("pts");
  list.innerHTML = n ? "" : '<div class="empty">No chapters yet. Fly somewhere and press P.</div>';
  wps.forEach((_, i) => {
    const u = wpT[i] ?? (n > 1 ? i / (n - 1) : 0);
    const cls = (i === 0 ? " first" : "") + (i === n - 1 && n > 1 ? " last" : "") + (i === selected ? " sel" : "");
    if (curve) {
      const mk = document.createElement("div");
      mk.className = "mk" + cls;
      mk.style.left = "calc(8px + (100% - 16px) * " + u + ")";
      mk.innerHTML = "<i>" + (i + 1) + "</i>" + fmtT(u * dur);
      mk.title = "Chapter " + (i + 1) + (wps[i].name ? " · " + wps[i].name : "") + " · " + fmtT(u * dur);
      const movable = i > 0; // the first point is pinned to 0:00; the last one sets the video length
      if (movable) {
        mk.style.cursor = "ew-resize";
        mk.title += " · drag to retime (past the end = longer video) · double-click to reset";
      }
      let dragging = false, moved = false, S0 = [], S = [], newDur = dur;
      const GAP = 0.5; // minimum seconds between points
      mk.addEventListener("pointerdown", (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        dragging = true;
        moved = false;
        S0 = wpT.map((x) => x * dur);
        S = S0.slice();
        newDur = dur;
        try { mk.setPointerCapture(e.pointerId); } catch {}
      });
      mk.addEventListener("pointermove", (e) => {
        if (!dragging || !movable) return;
        const r = $("track").getBoundingClientRect();
        const frac = (e.clientX - r.left - 8) / Math.max(r.width - 16, 1);
        const s = clamp(frac * dur, GAP * i, Math.max(dur * 3, 30));
        if (Math.abs(s - S0[i]) > 0.05) moved = true;
        S = S0.slice();
        S[i] = s;
        for (let j = 0; j < i; j++) S[j] = Math.min(S0[j], s - GAP * (i - j));
        for (let j = i + 1; j < n; j++) S[j] = Math.max(S0[j], s + GAP * (j - i));
        newDur = i === n - 1 ? s : Math.max(dur, S[n - 1]);
        [...marks.children].forEach((el, j) => {
          el.style.left = "calc(8px + (100% - 16px) * " + S[j] / newDur + ")";
          el.lastChild.textContent = fmtT(S[j]);
        });
        setClock(fmtT(S[i]), newDur); setPlayhead(S[i] / newDur);
      });
      mk.addEventListener("pointerup", () => {
        if (!dragging) return;
        dragging = false;
        if (moved) {
          const d = Math.max(+newDur.toFixed(1), 2);
          pathData.duration = d;
          for (let j = 1; j < n - 1; j++) wps[j].t = +(S[j] / d).toFixed(4);
          save();
          rebuildPath();
          hudFlash("Chapter " + (i + 1) + " at " + fmtT(S[i]) + " · video length " + fmtT(d));
        } else jumpTo(i);
      });
      mk.addEventListener("dblclick", () => {
        if (!movable || wps[i].t == null) return;
        delete wps[i].t;
        save();
        rebuildPath();
        hudFlash("Chapter " + (i + 1) + " timing reset");
      });
      marks.appendChild(mk);
    }
    const row = document.createElement("div");
    row.className = "pt" + cls;
    const dflt = i === 0 ? "Start" : i === n - 1 ? "End" : "Chapter";
    const nm = wps[i].name;
    row.innerHTML = "<b>" + (i + 1) + "</b><span class=\"nm" + (nm ? "" : " dflt") + "\"></span><em>" + (curve ? fmtT(u * dur) : "–") + "</em><button class=\"ren\" title=\"Rename\" aria-label=\"Rename chapter\"><svg viewBox=\"0 0 16 16\" width=\"14\" height=\"14\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.4\" stroke-linecap=\"round\" stroke-linejoin=\"round\" aria-hidden=\"true\"><path d=\"M11.2 2.3a1.6 1.6 0 0 1 2.3 2.3L5.4 12.7 2 14l1.3-3.4z\"/><path d=\"M10 3.5l2.5 2.5\"/></svg></button>";
    row.querySelector(".nm").textContent = nm || dflt;
    const startRename = () => {
      const span = row.querySelector(".nm");
      if (!span || !AUTHOR) return;
      const inp = document.createElement("input");
      inp.type = "text";
      inp.value = nm || "";
      inp.placeholder = dflt;
      inp.maxLength = 40;
      inp.className = "nmIn";
      span.replaceWith(inp);
      inp.focus();
      inp.select();
      let done = false;
      const finish = (commit) => {
        if (done) return;
        done = true;
        if (commit) {
          const v = inp.value.trim();
          if (v) wps[i].name = v;
          else delete wps[i].name;
          save();
        }
        renderTimeline();
      };
      inp.addEventListener("keydown", (e) => {
        e.stopPropagation();
        if (e.key === "Enter") finish(true);
        else if (e.key === "Escape") finish(false);
      });
      inp.addEventListener("blur", () => finish(true));
      inp.addEventListener("click", (e) => e.stopPropagation());
    };
    row.querySelector(".ren").addEventListener("click", (e) => {
      e.stopPropagation();
      startRename();
    });
    row._rename = startRename;
    // Double-click anywhere on a chapter row to rename it. Counted by hand because the first click jumps and redraws the list, which would swallow a normal dblclick.
    row.addEventListener("click", () => {
      const now = performance.now();
      if (AUTHOR && lastRowClick.i === i && now - lastRowClick.t < 400) {
        lastRowClick = { i: -1, t: 0 };
        const r = list.children[i];
        (r && r._rename ? r._rename : startRename)();
        return;
      }
      lastRowClick = { i, t: now };
      jumpTo(i);
    });
    list.appendChild(row);
  });
}

// The route is a chain of cubic bezier segments. Each point has one smooth tangent handle H:
// the curve leaves the point along +H and arrives along +H, so dragging it bends the path there.
class BezierPath extends THREE.Curve {
  constructor(pts, hs, hi) {
    super();
    this.pts = pts;
    this.hs = hs; // leaving handle of each point
    this.hi = hi || hs; // arriving handle of each point
  }
  getPoint(t, target = new THREE.Vector3()) {
    const n = this.pts.length - 1;
    const s = clamp(t, 0, 1) * n;
    const i = Math.min(Math.floor(s), n - 1);
    const f = s - i, g = 1 - f;
    const p0 = this.pts[i], p3 = this.pts[i + 1];
    const p1 = _b1.copy(p0).add(this.hs[i]);
    const p2 = _b2.copy(p3).sub(this.hi[i + 1]);
    const a = g * g * g, b = 3 * g * g * f, c = 3 * g * f * f, d = f * f * f;
    return target.set(
      a * p0.x + b * p1.x + c * p2.x + d * p3.x,
      a * p0.y + b * p1.y + c * p2.y + d * p3.y,
      a * p0.z + b * p1.z + c * p2.z + d * p3.z
    );
  }
}
const _b1 = new THREE.Vector3(), _b2 = new THREE.Vector3();
// automatic handles (used until you drag one): the path leaves and arrives along one smooth direction, and each side is
// a third of the distance to that side's neighbour, so a short hop never squeezes the curve into a sharp corner
function autoHandles(i, pts) {
  const n = pts.length, p = pts[i];
  const dl = i > 0 ? p.distanceTo(pts[i - 1]) : 0, dr = i < n - 1 ? p.distanceTo(pts[i + 1]) : 0;
  const dir = new THREE.Vector3();
  if (i > 0 && dl > 1e-9) dir.add(p.clone().sub(pts[i - 1]).divideScalar(dl));
  if (i < n - 1 && dr > 1e-9) dir.add(pts[i + 1].clone().sub(p).divideScalar(dr));
  if (dir.lengthSq() < 1e-12) return { out: new THREE.Vector3(), inn: new THREE.Vector3() };
  dir.normalize();
  return { out: dir.clone().multiplyScalar(dr / 3), inn: dir.clone().multiplyScalar(dl / 3) };
}
function handleVecs(wps) {
  const pts = wps.map((w) => new THREE.Vector3(...w.p));
  const out = [], inn = [];
  wps.forEach((w, i) => {
    if (w.h) {
      // your handle sets the direction and strength, but is capped to 60% of the way to each neighbour so it cannot loop the path
      const v = new THREE.Vector3(...w.h);
      const dl = i > 0 ? pts[i].distanceTo(pts[i - 1]) : Infinity, dr = i < pts.length - 1 ? pts[i].distanceTo(pts[i + 1]) : Infinity;
      out.push(v.clone().clampLength(0, 0.6 * dr));
      // w.hb: a separate arriving handle, set when one side was dragged on its own (Alt / Cmd + drag)
      inn.push((w.hb ? new THREE.Vector3(...w.hb) : v.clone()).clampLength(0, 0.6 * dl));
    } else {
      const a = autoHandles(i, pts);
      out.push(a.out);
      inn.push(a.inn);
    }
  });
  return { pts, hs: out, hi: inn };
}
// the two handle ends of a point (forward = +H, back = -H), for drawing and picking
function tangentEnds(i, out) {
  const wps = pathData.waypoints;
  const { pts, hs, hi } = handleVecs(wps);
  const p = pts[i];
  out.fwd = p.clone().add(hs[i]);
  out.back = p.clone().sub(hi[i]);
  return out;
}
function makeTangentHandle() {
  const S = 96, c = document.createElement("canvas");
  c.width = c.height = S;
  const x = c.getContext("2d");
  x.translate(S / 2, S / 2);
  x.rotate(Math.PI / 4);
  x.fillStyle = "#b388ff";
  x.strokeStyle = "#111";
  x.lineWidth = 8;
  x.fillRect(-26, -26, 52, 52);
  x.strokeRect(-26, -26, 52, 52);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, depthTest: false, transparent: true }));
}
const _te = {};
function pickTangent(e) {
  if (selected < 0 || !pathData.waypoints[selected] || pathData.waypoints.length < 2) return null;
  const n = pathData.waypoints.length;
  tangentEnds(selected, _te);
  let best = null, bestD = 20;
  for (const side of ["fwd", "back"]) {
    if ((side === "back" && selected === 0) || (side === "fwd" && selected === n - 1)) continue;
    const sp = toScreen(_te[side]);
    if (!sp) continue;
    const d = Math.hypot(sp[0] - e.clientX, sp[1] - e.clientY);
    if (d < bestD) { bestD = d; best = { i: selected, side }; }
  }
  return best;
}

function rebuildPath() {
  const wps = pathData.waypoints;
  curve = null;
  wpU = [];
  wpT = [];
  if (pathLine) {
    overlay.remove(pathLine);
    pathLine.geometry.dispose();
    pathLine = null;
  }
  disposeGroup(markers);
  if (selected >= wps.length) selected = wps.length - 1;
  if (wps.length >= 2) {
    const { pts, hs, hi } = handleVecs(wps);
    curve = new BezierPath(pts, hs, hi);
    const per = 100;
    curve.arcLengthDivisions = (wps.length - 1) * per;
    curve.updateArcLengths();
    const lens = curve.getLengths((wps.length - 1) * per);
    const total = lens[lens.length - 1] || 1;
    wpU = wps.map((_, i) => lens[i * per] / total);
    wpU[0] = 0;
    wpU[wps.length - 1] = 1;
    // timeline position: custom (dragged) time if set, else wherever the point sits along the route
    const N = wps.length;
    wpT = wps.map((w, i) => (i === 0 ? 0 : i === N - 1 ? 1 : w.t ?? wpU[i]));
    for (let i = 1; i < N - 1; i++) wpT[i] = clamp(wpT[i], wpT[i - 1] + T_GAP, 1 - T_GAP * (N - 1 - i));
    buildTimeMap();
    buildRotations(wps);
    buildTracks();
  }
  if (AUTHOR) {
    const r = diag * 0.005;
    if (curve) {
      // path as a thin tube with a start -> end colour gradient, so the flow direction reads at a glance
      const segs = Math.max(120, wps.length * 60);
      const radial = 6;
      const g = new THREE.TubeGeometry(curve, segs, diag * 0.0016, radial, false);
      const cols = new Float32Array(g.attributes.position.count * 3);
      const c0 = new THREE.Color(0x6ee7a8), c1 = new THREE.Color(0xffb454), c2 = new THREE.Color(0xff4a4a);
      const tmp = new THREE.Color();
      for (let i = 0; i < g.attributes.position.count; i++) {
        const t = Math.floor(i / (radial + 1)) / segs;
        if (t < 0.5) tmp.copy(c0).lerp(c1, t * 2);
        else tmp.copy(c1).lerp(c2, (t - 0.5) * 2);
        cols.set([tmp.r, tmp.g, tmp.b], i * 3);
      }
      g.setAttribute("color", new THREE.BufferAttribute(cols, 3));
      pathLine = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ vertexColors: true, depthTest: false }));
      pathLine.renderOrder = 999;
      overlay.add(pathLine);

      // direction arrows every ~6% of the route
      const up = new THREE.Vector3(0, 1, 0);
      const arrows = Math.max(4, Math.round(1 / 0.06));
      for (let k = 1; k < arrows; k++) {
        const u = k / arrows;
        const p = curve.getPointAt(u);
        const tan = curve.getTangentAt(u).normalize();
        const cone = new THREE.Mesh(
          new THREE.ConeGeometry(r * 0.38, r * 1.3, 8),
          new THREE.MeshBasicMaterial({ color: 0xffffff, depthTest: false, transparent: true, opacity: 0.6 })
        );
        cone.position.copy(p);
        cone.quaternion.setFromUnitVectors(up, tan);
        cone.renderOrder = 1000;
        markers.add(cone);
      }
    }
    wps.forEach((w, i) => {
      const sel = i === selected;
      const color = sel ? 0x5cc8ff : 0xffb454; // every dot the same; only the selected one differs
      // the point itself: a numbered ball (one sprite, so the number can never drift off the ball)
      const m = makeBall(i + 1, color, sel);
      m.position.set(...w.p);
      m.userData.k = sel ? 1.35 : 1;
      m.renderOrder = 1001;
      markers.add(m);

      // look direction: a short line + dot showing where the camera is aimed at this point
      const dir = new THREE.Vector3(0, 0, -1).applyQuaternion(new THREE.Quaternion(...w.q));
      const tip = m.position.clone().addScaledVector(dir, LOOK_LEN());
      const look = new THREE.Line(
        new THREE.BufferGeometry().setFromPoints([m.position.clone(), tip]),
        new THREE.LineBasicMaterial({ color: sel ? 0x5cc8ff : 0xffffff, depthTest: false, transparent: true, opacity: 0.8 })
      );
      look.renderOrder = 1001;
      markers.add(look);
      const dot = makeHandle(sel);
      dot.userData.k = sel ? 0.5 : 0.32;
      dot.position.copy(tip);
      dot.renderOrder = 1002;
      markers.add(dot);


    });
    // curve handles of the selected point (purple diamonds): drag to bend the path there
    if (editing && selected >= 0 && wps.length >= 2) {
      tangentEnds(selected, _te);
      const w = wps[selected];
      const ends = [];
      if (selected < wps.length - 1) ends.push(_te.fwd);
      if (selected > 0) ends.push(_te.back);
      const base = new THREE.Vector3(...w.p);
      ends.forEach((pt) => {
        const ln = new THREE.Line(
          new THREE.BufferGeometry().setFromPoints([base, pt]),
          new THREE.LineBasicMaterial({ color: 0xb388ff, depthTest: false, transparent: true, opacity: 0.9 })
        );
        ln.renderOrder = 1001;
        markers.add(ln);
        const hd = makeTangentHandle();
        hd.position.copy(pt);
        hd.userData.k = 0.55;
        hd.renderOrder = 1002;
        markers.add(hd);
      });
    }
  }
  updateHud();
  renderTimeline();
  speedDirty = true;
}

const _q0 = new THREE.Quaternion();
const _q1 = new THREE.Quaternion();
// Camera rotation between points: SQUAD (a smooth quaternion spline) instead of an ease-in/out at every point,
// so the view keeps turning steadily through a point rather than stopping and starting.
let rotQ = [], rotS = [];
const qLog = (q) => {
  const s = Math.hypot(q.x, q.y, q.z);
  if (s < 1e-9) return new THREE.Vector3();
  const a = Math.atan2(s, q.w) / s;
  return new THREE.Vector3(q.x * a, q.y * a, q.z * a);
};
const qExp = (v) => {
  const a = v.length();
  if (a < 1e-9) return new THREE.Quaternion();
  const s = Math.sin(a) / a;
  return new THREE.Quaternion(v.x * s, v.y * s, v.z * s, Math.cos(a));
};
function buildRotations(wps) {
  const n = wps.length;
  rotQ = wps.map((w) => new THREE.Quaternion(...w.q).normalize());
  for (let i = 1; i < n; i++) if (rotQ[i].dot(rotQ[i - 1]) < 0) rotQ[i].set(-rotQ[i].x, -rotQ[i].y, -rotQ[i].z, -rotQ[i].w);
  rotS = rotQ.map((q, i) => {
    const inv = q.clone().invert();
    const l1 = i < n - 1 ? qLog(inv.clone().multiply(rotQ[i + 1])) : new THREE.Vector3();
    const l0 = i > 0 ? qLog(inv.clone().multiply(rotQ[i - 1])) : new THREE.Vector3();
    return q.clone().multiply(qExp(l1.add(l0).multiplyScalar(-0.25)));
  });
}
const _qa = new THREE.Quaternion(), _qb = new THREE.Quaternion();
// The camera follows the route and the headings you authored exactly, with no filtering. Filtering rounds corners off by letting
// the camera drift past or lag behind a point, which is what shows up as sway. Position comes straight from the route and the speed
// graph. Heading and tilt are each one smooth curve through your points that is monotone: between two points it only ever goes
// one way, so it can never overshoot and swing back, and it eases to a stop wherever the view holds or the turn changes direction.
let rotSpline = null, posTrack = null, posM = 0;
// Position: the route can have tight corners where you bent it hard. A gentle filter (run forward and then backward, so it adds no
// lag and cannot overshoot) rounds only those corners off. It is deliberately light, and nothing is added back afterwards.
const POS_HZ = 30, POS_TAU = 0.7;
function pchip(xs, ys) {
  const n = xs.length, h = [], d = [];
  for (let i = 0; i < n - 1; i++) { h.push(Math.max(xs[i + 1] - xs[i], 1e-9)); d.push((ys[i + 1] - ys[i]) / h[i]); }
  const m = new Array(n).fill(0); // the first and last views start and finish at rest
  for (let i = 1; i < n - 1; i++) {
    if (d[i - 1] * d[i] <= 0) continue;
    const w1 = 2 * h[i] + h[i - 1], w2 = h[i] + 2 * h[i - 1];
    m[i] = (w1 + w2) / (w1 / d[i - 1] + w2 / d[i]); // weighted harmonic mean: never steeper than either side, so no overshoot
  }
  return { xs, ys, m, h };
}
function pchipAt(sp, x) {
  const n = sp.xs.length;
  let j = 0;
  while (j < n - 2 && x > sp.xs[j + 1]) j++;
  const h = sp.h[j], t = clamp((x - sp.xs[j]) / h, 0, 1), t2 = t * t, t3 = t2 * t;
  return (2 * t3 - 3 * t2 + 1) * sp.ys[j] + (t3 - 2 * t2 + t) * h * sp.m[j] + (-2 * t3 + 3 * t2) * sp.ys[j + 1] + (t3 - t2) * h * sp.m[j + 1];
}
function buildTracks() {
  rotSpline = null;
  posTrack = null;
  const n = pathData.waypoints.length;
  if (n < 2 || !curve) return;
  const fwd = new THREE.Vector3(), yaw = [], pit = [];
  for (let i = 0; i < n; i++) {
    fwd.set(0, 0, -1).applyQuaternion(rotQ[i]);
    pit.push(Math.asin(clamp(fwd.y, -1, 1)));
    let y = Math.abs(fwd.y) > 0.998 && i > 0 ? yaw[i - 1] : Math.atan2(-fwd.x, -fwd.z); // looking straight up or down: keep the heading
    if (i > 0) y += 2 * Math.PI * Math.round((yaw[i - 1] - y) / (2 * Math.PI)); // each turn the short way round
    yaw.push(y);
  }
  rotSpline = { yaw: pchip(wpT, yaw), pit: pchip(wpT, pit) };
  const dur = Math.max(pathData.duration, 2), M = Math.max(8, Math.ceil(dur * POS_HZ) + 1);
  const ps = [];
  for (let k = 0; k < M; k++) ps.push(curve.getPointAt(clamp(tlToU(k / (M - 1)), 0, 1), new THREE.Vector3()));
  const pad = Math.ceil(POS_HZ * 4 * POS_TAU), a = 1 - Math.exp(-1 / POS_HZ / POS_TAU);
  const P = [...Array(pad).fill(ps[0]), ...ps, ...Array(pad).fill(ps[M - 1])].map((v) => v.clone());
  for (let r = 0; r < 2; r++) {
    for (let k = 1; k < P.length; k++) P[k].lerpVectors(P[k - 1], P[k], a);
    for (let k = P.length - 2; k >= 0; k--) P[k].lerpVectors(P[k + 1], P[k], a);
  }
  posTrack = P.slice(pad, pad + M);
  posM = M;
}
const _camEuler = new THREE.Euler(0, 0, 0, "YXZ");
// pose at timeline position tau (0..1)
function samplePathT(tau, outPos, outQuat) {
  tau = clamp(tau, 0, 1);
  if (posTrack) {
    const sp = tau * (posM - 1), i = Math.min(Math.floor(sp), posM - 2);
    outPos.copy(posTrack[i]).lerp(posTrack[i + 1], sp - i);
  } else curve.getPointAt(clamp(tlToU(tau), 0, 1), outPos);
  if (!rotSpline) return;
  _camEuler.set(pchipAt(rotSpline.pit, tau), pchipAt(rotSpline.yaw, tau), 0, "YXZ");
  outQuat.setFromEuler(_camEuler);
}
// debugging helper (author mode): the camera pose the tour really uses at a time, as x y z + yaw pitch roll in degrees
if (AUTHOR) window.__cam = (sec) => { const p = new THREE.Vector3(), q = new THREE.Quaternion(), e = new THREE.Euler(); samplePathT(sec / Math.max(pathData.duration, 1), p, q); e.setFromQuaternion(q, "YXZ"); return [p.x, p.y, p.z, e.y * R2D, e.x * R2D, e.z * R2D]; };
function samplePath(u, outPos, outQuat) {
  const wps = pathData.waypoints;
  u = clamp(u, 0, 1);
  curve.getPointAt(u, outPos);
  let j = 0;
  while (j < wps.length - 2 && u > wpU[j + 1]) j++;
  const span = Math.max(wpU[j + 1] - wpU[j], 1e-6);
  const l = clamp((u - wpU[j]) / span, 0, 1);
  _qa.copy(rotQ[j]).slerp(rotQ[j + 1], l);
  _qb.copy(rotS[j]).slerp(rotS[j + 1], l);
  outQuat.copy(_qa).slerp(_qb, 2 * l * (1 - l));
}

/* ------------------------------------------------------------------ *
 *  Tour state
 * ------------------------------------------------------------------ */
let tourU = 0,
  tourTarget = 0,
  playing = false;
let lookYaw = 0,
  lookPitch = 0;
const _p = new THREE.Vector3();
const _pq = new THREE.Quaternion();
const _off = new THREE.Quaternion();
const _tq = new THREE.Quaternion();

// Where on the tour path is closest to a spot in the scene (coarse scan, then a finer pass around the best hit).
const _np = new THREE.Vector3(), _nq = new THREE.Quaternion();
function nearestTourU(pos) {
  let best = 0, bd = Infinity;
  const scan = (a, b, n) => {
    for (let i = 0; i <= n; i++) {
      const u = a + ((b - a) * i) / n;
      samplePathT(u, _np, _nq);
      const d = _np.distanceToSquared(pos);
      if (d < bd) { bd = d; best = u; }
    }
  };
  scan(0, 1, 600);
  scan(Math.max(0, best - 0.003), Math.min(1, best + 0.003), 60);
  return best;
}
function setMode(m, immediate, keepPlayhead) {
  if (m === "tour" && !curve) return;
  if (mode === "free" && m === "tour" && !AUTHOR && !immediate) {
    // Visitors: pick the tour up from the spot nearest to where they are, hidden behind a quick dip to black.
    const veil = $("veil");
    const u = nearestTourU(camera.position);
    if (!veil || matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setMode("tour", true);
      return snapTour(u);
    }
    clearTimeout(setMode.t);
    veil.style.transitionDuration = "0.22s";
    veil.style.opacity = "1";
    setMode.t = setTimeout(() => {
      setMode("tour", true);
      snapTour(u);
      veil.style.transitionDuration = "0.45s";
      veil.style.opacity = "0";
    }, 240);
    return;
  }
  if (mode === "free" && m === "tour") {
    // keep the playhead where it was, so going back to the tour resumes instead of restarting; with a point selected it starts at that point
    if (AUTHOR && !keepPlayhead && selected >= 0 && wpT[selected] != null) snapTour(wpT[selected]); // start right at the selected point
    else tourU = tourTarget;
    lookYaw = lookPitch = 0;
  }
  if (mode === "tour" && m === "free") {
    syncYawPitchFromCamera();
    playing = false;
  }
  mode = m;
  document.body.dataset.mode = mode;
  $("modeBtn").textContent = mode === "tour" ? "Explore freely" : "Back to tour";
  $("playBtn").textContent = playing ? "❚❚" : "▶";
  updateHud();
}

function startPose() {
  const wps = pathData.waypoints;
  if (wps.length) {
    camera.position.set(...wps[0].p);
    camera.quaternion.set(...wps[0].q);
    syncYawPitchFromCamera();
  } else {
    camera.position.copy(center);
    yaw = 0;
    pitch = 0;
    setCameraFromYawPitch();
  }
}

/* ------------------------------------------------------------------ *
 *  Input
 * ------------------------------------------------------------------ */
let drag = null;
const raycaster = new THREE.Raycaster();
const _ndc = new THREE.Vector2();
const _hit = new THREE.Vector3();
const _pv = new THREE.Vector3();

function toScreen(v3) {
  _pv.copy(v3).project(camera);
  if (_pv.z > 1 || _pv.z < -1) return null;
  const r = canvas.getBoundingClientRect();
  return [(_pv.x * 0.5 + 0.5) * r.width + r.left, (-_pv.y * 0.5 + 0.5) * r.height + r.top];
}
function setRay(e) {
  const r = canvas.getBoundingClientRect();
  _ndc.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
  raycaster.setFromCamera(_ndc, camera);
}
// nearest waypoint within ~18px of the pointer (screen space, so it works through walls)
function pickWaypoint(e) {
  let best = -1, bestD = 30;
  pathData.waypoints.forEach((w, i) => {
    const sp = toScreen(_v3.set(...w.p));
    if (!sp) return;
    const d = Math.hypot(sp[0] - e.clientX, sp[1] - e.clientY);
    if (d < bestD) { bestD = d; best = i; }
  });
  return best;
}
const _v3 = new THREE.Vector3();

function selectPoint(i, msg) {
  selected = i;
  rebuildPath();
  if (msg && i >= 0) hudFlash("Chapter " + (i + 1) + " selected · drag to move · V view · U update · ⌫ delete");
}

canvas.addEventListener("pointerdown", (e) => {
  drag = { type: e.pointerType, x: e.clientX, y: e.clientY, sx: e.clientX, sy: e.clientY, moved: false, point: -1, look: -1, tan: null };
  if (AUTHOR && !preview && !editing && mode === "free" && e.button === 0 && pickWaypoint(e) >= 0) {
    hudFlash("Turn on Edit (top right, or press M) to move chapters");
  }
  if (AUTHOR && !preview && editing && mode === "free" && e.button === 0) {
    const th = pickTangent(e);
    if (th) {
      drag.tan = th;
      drag.tan.solo = e.altKey || e.metaKey; // Alt (Option) or Cmd: bend only this side of the point
      if (drag.tan.solo) {
        const wq = pathData.waypoints[th.i];
        if (!wq.h || !wq.hb) {
          const hv = handleVecs(pathData.waypoints);
          if (!wq.h) wq.h = hv.hs[th.i].toArray().map((x) => +x.toFixed(5));
          if (!wq.hb) wq.hb = hv.hi[th.i].toArray().map((x) => +x.toFixed(5));
        }
        hudFlash("One side only · the other side stays put");
      }
      tangentEnds(th.i, _te);
      const tp = _te[th.side];
      drag.plane = new THREE.Plane().setFromNormalAndCoplanarPoint(e.shiftKey ? new THREE.Vector3(0, 1, 0) : camera.getWorldDirection(new THREE.Vector3()), tp);
      setRay(e);
      const h0 = raycaster.ray.intersectPlane(drag.plane, new THREE.Vector3());
      drag.offset = h0 ? h0.sub(tp) : new THREE.Vector3();
      try { canvas.setPointerCapture(e.pointerId); } catch {}
      document.body.classList.add("dragging");
      return;
    }
    const lk = pickLook(e);
    if (lk >= 0) {
      drag.look = lk;
      if (selected !== lk) selectPoint(lk);
      try { canvas.setPointerCapture(e.pointerId); } catch {}
      document.body.classList.add("dragging");
      return;
    }
    const hit = pickWaypoint(e);
    if (hit >= 0) {
      drag.point = hit;
      const w = pathData.waypoints[hit];
      const p = new THREE.Vector3(...w.p);
      // drag plane: facing the camera, or horizontal when Shift is held (keeps height)
      const normal = e.shiftKey ? new THREE.Vector3(0, 1, 0) : camera.getWorldDirection(new THREE.Vector3());
      drag.plane = new THREE.Plane().setFromNormalAndCoplanarPoint(normal, p);
      setRay(e);
      drag.offset = raycaster.ray.intersectPlane(drag.plane, new THREE.Vector3()) ? _hit.copy(raycaster.ray.intersectPlane(drag.plane, new THREE.Vector3())).sub(p).clone() : new THREE.Vector3();
      if (selected !== hit) selectPoint(hit, true);
    }
  }
  try {
    canvas.setPointerCapture(e.pointerId);
  } catch {}
  document.body.classList.add("dragging");
});
canvas.addEventListener("pointermove", (e) => {
  if (AUTHOR && !preview && editing && !drag && mode === "free") canvas.style.cursor = pickTangent(e) || pickLook(e) >= 0 || pickWaypoint(e) >= 0 ? "grab" : "crosshair";
  if (!drag) return;
  if (Math.hypot(e.clientX - drag.sx, e.clientY - drag.sy) > 4) drag.moved = true;
  if (drag.tan) {
    setRay(e);
    const hit = raycaster.ray.intersectPlane(drag.plane, new THREE.Vector3());
    if (hit) {
      hit.sub(drag.offset);
      const w = pathData.waypoints[drag.tan.i];
      const v = hit.sub(new THREE.Vector3(...w.p));
      if (drag.tan.side === "back") v.negate();
      const va = v.toArray().map((x) => +x.toFixed(5));
      if (drag.tan.solo) {
        if (drag.tan.side === "back") w.hb = va;
        else w.h = va;
      } else {
        w.h = va;
        delete w.hb;
      }
      rebuildPath();
    }
    return;
  }
  if (drag.look >= 0) {
    // aim: where the pointer ray meets a sphere around the point (or its closest approach)
    setRay(e);
    const w = pathData.waypoints[drag.look];
    const c = _lt.set(...w.p);
    const L = LOOK_LEN();
    const ray = raycaster.ray;
    const curTip = lookTip(drag.look, new THREE.Vector3());
    const oc = ray.origin.clone().sub(c);
    const bq = oc.dot(ray.direction), disc = bq * bq - (oc.lengthSq() - L * L);
    let dirv;
    if (disc >= 0) {
      // the ray crosses the sphere twice; take the crossing nearest the current handle so it never flips to the far side
      const sq = Math.sqrt(disc);
      const a1 = ray.at(-bq - sq, new THREE.Vector3()), a2 = ray.at(-bq + sq, new THREE.Vector3());
      dirv = (a1.distanceToSquared(curTip) < a2.distanceToSquared(curTip) ? a1 : a2).sub(c);
    } else {
      const t = Math.max(0, ray.direction.dot(c.clone().sub(ray.origin)));
      dirv = ray.at(t, new THREE.Vector3()).sub(c);
    }
    if (dirv.lengthSq() > 1e-9) {
      dirv.normalize();
      const up = Math.abs(dirv.y) > 0.98 ? new THREE.Vector3(0, 0, -1) : new THREE.Vector3(0, 1, 0);
      const mat = new THREE.Matrix4().lookAt(c, c.clone().add(dirv), up);
      w.q = new THREE.Quaternion().setFromRotationMatrix(mat).toArray().map((v) => +v.toFixed(6));
      rebuildPath();
    }
    return;
  }
  if (drag.point >= 0) {
    setRay(e);
    const hit = raycaster.ray.intersectPlane(drag.plane, new THREE.Vector3());
    if (hit) {
      hit.sub(drag.offset);
      pathData.waypoints[drag.point].p = hit.toArray().map((v) => +v.toFixed(5));
      rebuildPath();
    }
    return;
  }
  const dx = e.clientX - drag.x,
    dy = e.clientY - drag.y;
  drag.x = e.clientX;
  drag.y = e.clientY;
  if (mode === "free") {
    const sens = drag.type === "touch" ? 0.0042 : 0.003; // fingers need a little more turn per pixel
    yaw -= dx * sens;
    pitch = clamp(pitch - dy * sens, -1.5, 1.5);
    setCameraFromYawPitch();
  } else {
    // Dragging the scene only ever looks around (360° sideways, up and down); on a phone too. Only the timeline bar moves playback.
    const sens = drag.type === "touch" ? 0.0042 : 0.003;
    lookYaw = wrapPi(lookYaw - dx * sens);
    lookPitch = clamp(lookPitch - dy * sens, -1.45, 1.45);
  }
});
const wrapPi = (a) => a - Math.PI * 2 * Math.floor((a + Math.PI) / (Math.PI * 2)); // keep an angle in -180°..180° so easing back takes the short way round
const endDrag = () => {
  if (drag) {
    if ((drag.point >= 0 || drag.look >= 0 || drag.tan) && drag.moved) save();
    // plain click on empty space = deselect
    else if (AUTHOR && !preview && drag.point < 0 && drag.look < 0 && !drag.tan && !drag.moved && selected >= 0) selectPoint(-1);
  }
  drag = null;
  document.body.classList.remove("dragging");
};
canvas.addEventListener("pointerup", endDrag);
canvas.addEventListener("pointercancel", endDrag);

// double-click on the path line = add a point right there
canvas.addEventListener("dblclick", (e) => {
  if (!AUTHOR || preview || !editing || mode !== "free") return;
  const th = pickTangent(e);
  if (th) {
    delete pathData.waypoints[th.i].h;
    delete pathData.waypoints[th.i].hb;
    save();
    rebuildPath();
    return hudFlash("Curve handle reset");
  }
  if (!curve) return;
  const N = 400;
  const pts = curve.getSpacedPoints(N);
  let best = -1, bestD = 14;
  pts.forEach((p, i) => {
    const sp = toScreen(p);
    if (!sp) return;
    const d = Math.hypot(sp[0] - e.clientX, sp[1] - e.clientY);
    if (d < bestD) { bestD = d; best = i; }
  });
  if (best < 0) return;
  const u = best / N;
  const wps = pathData.waypoints;
  let j = 0;
  while (j < wps.length - 2 && u > wpU[j + 1]) j++;
  samplePath(u, _p, _pq);
  wps.splice(j + 1, 0, {
    p: _p.toArray().map((v) => +v.toFixed(5)),
    q: _pq.toArray().map((v) => +v.toFixed(6)),
  });
  selected = j + 1;
  save();
  rebuildPath();
  hudFlash("Chapter added · drag it to shape the route");
});

canvas.addEventListener(
  "wheel",
  (e) => {
    e.preventDefault();
    if (mode === "tour") {
      tourTarget = clamp(tourTarget + e.deltaY * 0.0003, 0, 1);
      playing = false;
      $("playBtn").textContent = "▶";
    } else {
      speedMul = clamp(speedMul * Math.pow(1.0015, -e.deltaY), 0.05, 40);
    }
  },
  { passive: false }
);


/* ------------------------------------------------------------------ *
 *  Collision walls (author): a pen tool. Click the floor to drop points along the base of a wall; click the first point to close
 *  a shape (solid surface). Saved in path.json as  collision: { auto, walls: [{ pts: [[x, z], ...], closed }] }.
 * ------------------------------------------------------------------ */
const COL = { on: false, drawing: -1, sel: { w: -1, i: -1 }, hist: [], drag: null, down: null, grp: new THREE.Group() };
overlay.add(COL.grp);
function colData() {
  pathData.collision ??= { auto: true, walls: [] };
  pathData.collision.walls ??= [];
  return pathData.collision;
}
function colSnap() { COL.hist.push(JSON.stringify(colData())); if (COL.hist.length > 100) COL.hist.shift(); }
function colSave() { save(); colRebuild(); colPanelSync(); }
function colUndo() {
  if (!COL.hist.length) return hudFlash("Nothing to undo");
  pathData.collision = JSON.parse(COL.hist.pop());
  COL.drawing = -1; COL.sel = { w: -1, i: -1 };
  colSave();
  hudFlash("Undo");
}
const r2 = (v) => +v.toFixed(3);
function floorHit(e) {
  setRay(e);
  const o = raycaster.ray.origin, d = raycaster.ray.direction;
  if (floorGrid) {
    let pt = 0;
    for (let t = 0.15; t < 60; t += 0.04) {
      const x = o.x + d.x * t, y = o.y + d.y * t, z = o.z + d.z * t, f = floorAt(x, z);
      if (y < f) {
        // refine between the last step and this one
        let lo = pt, hi = t;
        for (let k = 0; k < 8; k++) {
          const m = (lo + hi) / 2;
          if (o.y + d.y * m < floorAt(o.x + d.x * m, o.z + d.z * m)) hi = m; else lo = m;
        }
        return [o.x + d.x * hi, o.z + d.z * hi];
      }
      pt = t;
    }
  }
  const fy = floorGrid ? floorAt(camera.position.x, camera.position.z) : 0;
  const t = d.y < -1e-4 ? (fy - o.y) / d.y : -1;
  return t > 0 ? [o.x + d.x * t, o.z + d.z * t] : null;
}
const _cp = new THREE.Vector3();
function colScreen(pt) {
  const y = floorAt(pt[0], pt[1]);
  return toScreen(_cp.set(pt[0], isFinite(y) ? y + 0.03 : 0, pt[1]));
}
function colPickPoint(e, within = 13) {
  let best = null, bd = within;
  colData().walls.forEach((w, wi) => w.pts.forEach((p, i) => {
    const s = colScreen(p);
    if (!s) return;
    const d = Math.hypot(s[0] - e.clientX, s[1] - e.clientY);
    if (d < bd) { bd = d; best = { w: wi, i }; }
  }));
  return best;
}
function colPickSegment(e, within = 10) {
  let best = null, bd = within;
  colData().walls.forEach((w, wi) => {
    const n = w.pts.length, m = w.closed && n >= 3 ? n : n - 1;
    for (let i = 0; i < m; i++) {
      const a = colScreen(w.pts[i]), b = colScreen(w.pts[(i + 1) % n]);
      if (!a || !b) continue;
      const dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy || 1;
      const t = clamp(((e.clientX - a[0]) * dx + (e.clientY - a[1]) * dy) / l2, 0, 1);
      const d = Math.hypot(e.clientX - (a[0] + dx * t), e.clientY - (a[1] + dy * t));
      if (d < bd) { bd = d; best = { w: wi, i, t }; }
    }
  });
  return best;
}
function colRebuild() {
  disposeGroup(COL.grp);
  const walls = colData().walls;
  const H = 1.8;
  walls.forEach((w, wi) => {
    const n = w.pts.length;
    if (!n) return;
    const ys = w.pts.map((p) => { const y = floorAt(p[0], p[1]); return isFinite(y) ? y : 0; });
    const active = COL.on && (COL.sel.w === wi || COL.drawing === wi);
    const col = active ? 0xffb454 : 0xff6b4a;
    const m = w.closed && n >= 3 ? n : n - 1;
    if (m > 0) {
      const pos = [], idx = [];
      for (let i = 0; i < m; i++) {
        const a = w.pts[i], b = w.pts[(i + 1) % n], ya = ys[i], yb = ys[(i + 1) % n];
        const k = pos.length / 3;
        pos.push(a[0], ya, a[1], b[0], yb, b[1], b[0], yb + H, b[1], a[0], ya + H, a[1]);
        idx.push(k, k + 1, k + 2, k, k + 2, k + 3);
      }
      const g = new THREE.BufferGeometry();
      g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
      g.setIndex(idx);
      COL.grp.add(new THREE.Mesh(g, new THREE.MeshBasicMaterial({ color: col, transparent: true, opacity: COL.on ? 0.2 : 0.1, side: THREE.DoubleSide, depthTest: false, depthWrite: false })));
      const lp = [];
      for (let i = 0; i <= m; i++) { const q = w.pts[i % n]; lp.push(q[0], ys[i % n] + 0.03, q[1]); }
      const lg = new THREE.BufferGeometry();
      lg.setAttribute("position", new THREE.Float32BufferAttribute(lp, 3));
      COL.grp.add(new THREE.Line(lg, new THREE.LineBasicMaterial({ color: col, depthTest: false, transparent: true, opacity: COL.on ? 1 : 0.6 })));
    }
    if (COL.on) {
      const pp = [];
      w.pts.forEach((q, i) => pp.push(q[0], ys[i] + 0.03, q[1]));
      const pg = new THREE.BufferGeometry();
      pg.setAttribute("position", new THREE.Float32BufferAttribute(pp, 3));
      COL.grp.add(new THREE.Points(pg, new THREE.PointsMaterial({ color: col, size: 9, sizeAttenuation: false, depthTest: false })));
      if (COL.sel.w === wi && COL.sel.i >= 0 && w.pts[COL.sel.i]) {
        const q = w.pts[COL.sel.i], sg = new THREE.BufferGeometry();
        sg.setAttribute("position", new THREE.Float32BufferAttribute([q[0], ys[COL.sel.i] + 0.03, q[1]], 3));
        COL.grp.add(new THREE.Points(sg, new THREE.PointsMaterial({ color: 0xffffff, size: 13, sizeAttenuation: false, depthTest: false })));
      }
      // first point of the wall being drawn: a ring so you can see where to click to close it
      if (COL.drawing === wi && n >= 3 && !w.closed) {
        const fg = new THREE.BufferGeometry();
        fg.setAttribute("position", new THREE.Float32BufferAttribute([w.pts[0][0], ys[0] + 0.03, w.pts[0][1]], 3));
        COL.grp.add(new THREE.Points(fg, new THREE.PointsMaterial({ color: 0x6ee7a8, size: 15, sizeAttenuation: false, depthTest: false })));
      }
    }
  });
}
function colPanelSync() {
  const c = colData();
  const n = c.walls.length, pts = c.walls.reduce((a, w) => a + w.pts.length, 0);
  $("colCount").textContent = n + (n === 1 ? " wall" : " walls") + ", " + pts + " pts";
  $("colAuto").checked = c.auto !== false;
}
function setColMode(on) {
  if (!AUTHOR || preview === true) return;
  COL.on = !!on;
  COL.drawing = -1; COL.sel = { w: -1, i: -1 };
  document.body.classList.toggle("coling", COL.on);
  $("colBtn").classList.toggle("on", COL.on);
  $("colPanel").hidden = !COL.on;
  if (COL.on) {
    if (editing) setEditing(false);
    if (mode === "tour") setMode("free", false, true);
    colPanelSync();
    hudFlash("Walls · click the floor along the base of a wall to drop points");
  } else hudFlash("Walls tool off");
  colRebuild();
}
function colFinish() {
  if (COL.drawing >= 0) {
    const w = colData().walls[COL.drawing];
    if (w && w.pts.length < 2) colData().walls.splice(COL.drawing, 1);
  }
  COL.drawing = -1;
  COL.sel = { w: -1, i: -1 };
  colSave();
}
function colDeletePoint(wi, i) {
  const c = colData(), w = c.walls[wi];
  if (!w) return;
  colSnap();
  w.pts.splice(i, 1);
  if (w.pts.length < 3) w.closed = false;
  if (!w.pts.length) { c.walls.splice(wi, 1); if (COL.drawing === wi) COL.drawing = -1; else if (COL.drawing > wi) COL.drawing--; }
  COL.sel = { w: -1, i: -1 };
  colSave();
}
function colDeleteWall(wi) {
  const c = colData();
  if (!c.walls[wi]) return;
  colSnap();
  c.walls.splice(wi, 1);
  if (COL.drawing === wi) COL.drawing = -1; else if (COL.drawing > wi) COL.drawing--;
  COL.sel = { w: -1, i: -1 };
  colSave();
}
if (AUTHOR) {
  const cb = $("colBtn");
  cb.hidden = true; // wall tool hidden for now
  cb.addEventListener("click", () => setColMode(!COL.on));
  $("colUndo").addEventListener("click", colUndo);
  $("colDelWall").addEventListener("click", () => (COL.sel.w >= 0 ? colDeleteWall(COL.sel.w) : hudFlash("Click a wall first")));
  $("colClose").addEventListener("click", () => {
    const w = colData().walls[COL.sel.w];
    if (!w) return hudFlash("Click a wall first");
    if (w.pts.length < 3) return hudFlash("A closed shape needs 3 or more points");
    colSnap(); w.closed = !w.closed; COL.drawing = -1; colSave();
  });
  $("colClear").addEventListener("click", () => {
    if (!colData().walls.length) return;
    if (!confirm("Remove every collision wall?")) return;
    colSnap(); colData().walls = []; COL.drawing = -1; COL.sel = { w: -1, i: -1 }; colSave();
  });
  $("colAuto").addEventListener("change", (e) => { colSnap(); colData().auto = e.target.checked; colSave(); hudFlash(e.target.checked ? "Auto-detect on" : "Auto-detect off · only your drawn walls block"); });
  colRebuild();

  canvas.addEventListener("pointerdown", (e) => {
    if (!COL.on || preview || e.button !== 0) return;
    COL.down = { x: e.clientX, y: e.clientY, moved: false, pt: colPickPoint(e) };
    if (COL.down.pt) {
      e.stopImmediatePropagation();
      const { w, i } = COL.down.pt;
      if (e.altKey) { COL.down = null; return colDeletePoint(w, i); }
      COL.drag = { w, i, snap: false };
      try { canvas.setPointerCapture(e.pointerId); } catch {}
    }
  }, true);
  canvas.addEventListener("pointermove", (e) => {
    if (!COL.on || preview) return;
    if (COL.down && Math.hypot(e.clientX - COL.down.x, e.clientY - COL.down.y) > 4) COL.down.moved = true;
    if (COL.drag) {
      e.stopImmediatePropagation();
      if (!COL.down.moved) return;
      const h = floorHit(e);
      if (!h) return;
      if (!COL.drag.snap) { colSnap(); COL.drag.snap = true; }
      const w = colData().walls[COL.drag.w];
      if (w) w.pts[COL.drag.i] = [r2(h[0]), r2(h[1])];
      colRebuild();
      return;
    }
    if (!COL.down) canvas.style.cursor = colPickPoint(e) ? "grab" : "crosshair";
  }, true);
  canvas.addEventListener("pointerup", (e) => {
    if (!COL.on || preview) return;
    const dn = COL.down; COL.down = null;
    if (COL.drag) {
      const d = COL.drag; COL.drag = null;
      e.stopImmediatePropagation();
      if (dn && !dn.moved) {
        // plain click on a point: close the shape (first point of the wall being drawn), keep drawing (end point), or just select it
        const c = colData(), w = c.walls[d.w];
        if (COL.drawing === d.w && d.i === 0 && w.pts.length >= 3) { colSnap(); w.closed = true; COL.drawing = -1; COL.sel = { w: d.w, i: -1 }; colSave(); return hudFlash("Shape closed"); }
        COL.sel = { w: d.w, i: d.i };
        if (!w.closed && (d.i === w.pts.length - 1 || d.i === 0) && COL.drawing !== d.w) {
          if (d.i === 0 && w.pts.length > 1) w.pts.reverse();
          COL.drawing = d.w; COL.sel = { w: d.w, i: w.pts.length - 1 };
          hudFlash("Keep drawing · Enter to finish");
        }
        colRebuild(); colPanelSync();
      } else colSave();
      return;
    }
    if (!dn || dn.moved || (e.target !== canvas)) return;
    const c = colData();
    if (COL.drawing < 0) {
      const sg = colPickSegment(e);
      if (sg) { COL.sel = { w: sg.w, i: -1 }; colRebuild(); return; }
    }
    const h = floorHit(e);
    if (!h) return hudFlash("Aim at the floor");
    colSnap();
    const pt = [r2(h[0]), r2(h[1])];
    if (COL.drawing < 0 || !c.walls[COL.drawing]) {
      c.walls.push({ pts: [pt], closed: false });
      COL.drawing = c.walls.length - 1;
    } else c.walls[COL.drawing].pts.push(pt);
    COL.sel = { w: COL.drawing, i: c.walls[COL.drawing].pts.length - 1 };
    colSave();
  }, true);
  canvas.addEventListener("pointercancel", () => { COL.down = null; COL.drag = null; }, true);
  canvas.addEventListener("contextmenu", (e) => {
    if (!COL.on) return;
    const p = colPickPoint(e);
    if (p) { e.preventDefault(); colDeletePoint(p.w, p.i); }
  });
  canvas.addEventListener("dblclick", (e) => {
    if (!COL.on || preview) return;
    e.stopImmediatePropagation();
    const c = colData();
    if (COL.drawing >= 0) {
      // the two clicks of the double-click each dropped a point on the same spot; keep one and finish
      const w = c.walls[COL.drawing];
      if (w && w.pts.length > 1) {
        const a = w.pts[w.pts.length - 1], b = w.pts[w.pts.length - 2];
        if (Math.hypot(a[0] - b[0], a[1] - b[1]) < 0.3) w.pts.pop();
      }
      return colFinish();
    }
    const sg = colPickSegment(e);
    if (!sg) return;
    const w = c.walls[sg.w], a = w.pts[sg.i], b = w.pts[(sg.i + 1) % w.pts.length];
    colSnap();
    w.pts.splice(sg.i + 1, 0, [r2(a[0] + (b[0] - a[0]) * sg.t), r2(a[1] + (b[1] - a[1]) * sg.t)]);
    COL.sel = { w: sg.w, i: sg.i + 1 };
    colSave();
  }, true);
  window.addEventListener("keydown", (e) => {
    if (e.target instanceof HTMLInputElement) return;
    const k = e.key.toLowerCase();
    if (!preview && !e.ctrlKey && !e.metaKey && !e.altKey && k === "b" && false) { e.stopImmediatePropagation(); return setColMode(!COL.on); }
    if (!COL.on) return;
    if ((e.ctrlKey || e.metaKey) && k === "z") { e.stopImmediatePropagation(); e.preventDefault(); return colUndo(); }
    if (k === "enter" || k === "escape") {
      e.stopImmediatePropagation();
      if (COL.drawing >= 0 || COL.sel.w >= 0) return colFinish();
      return setColMode(false);
    }
    if (k === "backspace" || k === "delete") {
      e.stopImmediatePropagation(); e.preventDefault();
      if (COL.sel.w >= 0 && COL.sel.i >= 0) return colDeletePoint(COL.sel.w, COL.sel.i);
      if (COL.sel.w >= 0) return colDeleteWall(COL.sel.w);
      return hudFlash("Click a point or wall first");
    }
  }, true);
}

window.addEventListener("keydown", (e) => {
  if (e.target instanceof HTMLInputElement) return;
  const k = e.key.toLowerCase();
  if (AUTHOR && !preview && (e.ctrlKey || e.metaKey) && (k === "c" || k === "x" || k === "v")) {
    e.preventDefault();
    return clipboardOp(k, e.shiftKey);
  }
  if (AUTHOR && !preview && eraseOn && (e.ctrlKey || e.metaKey) && (k === "z" || k === "y")) {
    // eraser is open: undo / redo applies to the selection and deleted spots
    e.preventDefault();
    return eraseStep(k === "y" || (k === "z" && e.shiftKey) ? 1 : -1);
  }
  if (AUTHOR && !preview && (e.ctrlKey || e.metaKey) && (k === "z" || k === "y")) {
    e.preventDefault();
    return stepHistory(k === "y" || e.shiftKey ? 1 : -1);
  }
  if (k === "r" && !e.ctrlKey && !e.metaKey && !(AUTHOR && !preview && eraseOn && tool === "box")) return resetView(); // in Erase / Merge with the box, R is Rotate instead
  if (AUTHOR && !preview && (e.key === "`" || e.code === "Backquote") && !e.ctrlKey && !e.metaKey) {
    // ` shows / hides the author help panel
    e.preventDefault();
    helpHidden = !helpHidden;
    try { localStorage.setItem("china26-help-hidden", helpHidden ? "1" : "0"); } catch {}
    return updateHud();
  }
  if (AUTHOR && !preview && eraseOn && window.eraseKey && window.eraseKey(e, k)) { e.preventDefault(); return; }
  if (AUTHOR && !preview && k === "k" && !e.ctrlKey && !e.metaKey && !e.altKey) return setErase(!eraseOn);
  if (k === "t" && !e.ctrlKey && !e.metaKey && !e.altKey && !e.repeat) {
    // T flips between the guided tour and free roam (needs a path to tour along)
    if (mode === "tour") return setMode("free");
    if (curve) return setMode("tour");
    return;
  }
  // WASD (and Q / E) while on the tour hands the camera over to free roam, right where the tour is
  if (mode === "tour" && ["w", "a", "s", "d", "q", "e"].includes(k) && !e.ctrlKey && !e.metaKey && !e.altKey) setMode("free");
  if (mode === "free") {
    if (["w", "a", "s", "d", "q", "e", "shift"].includes(k)) keys.add(k);
  }
  if (AUTHOR && preview && k === "escape") return setPreview(false);
  if (AUTHOR && !preview) {
    // Space anywhere = play / pause the tour (from free fly it jumps into the tour first)
    if (k === " ") {
      e.preventDefault();
      if (!curve) return;
      if (mode !== "tour") setMode("tour", false, true);
      togglePlay();
      return;
    }
    if (k === "backspace" || k === "delete") {
      e.preventDefault();
      if (e.shiftKey) {
        pathData.waypoints = [];
        selected = -1;
      } else if (selected >= 0) {
        pathData.waypoints.splice(selected, 1);
        selected = Math.min(selected, pathData.waypoints.length - 1);
      } else {
        pathData.waypoints.pop();
      }
      save();
      rebuildPath();
      if (!curve && mode === "tour") setMode("free");
      return;
    }
    if (k === "m") return pressEdit();
    if (k === "l") return window.__togglePts();
    if (k === "escape") return selectPoint(-1);
    if (k === "v" && selected >= 0) return viewFrom(selected);
    if (k === "u" && selected >= 0 && mode === "free") {
      const w = pathData.waypoints[selected];
      w.p = camera.position.toArray().map((v) => +v.toFixed(5));
      w.q = camera.quaternion.toArray().map((v) => +v.toFixed(6));
      save();
      rebuildPath();
      return hudFlash("Chapter " + (selected + 1) + " updated to this view");
    }
    if ((k === "[" || k === "]") && pathData.waypoints.length) {
      const n = pathData.waypoints.length;
      const i = selected < 0 ? (k === "]" ? 0 : n - 1) : (selected + (k === "]" ? 1 : -1) + n) % n;
      selectPoint(i);
      return viewFrom(i);
    }
    if (k === "o") return cycleOrientation();
    if (k === "g") {
      GROUND.on = !GROUND.on;
      return hudFlash("Ground lock " + (GROUND.on ? "on" : "off"));
    }
    if (k === "t") return setMode(mode === "tour" ? "free" : "tour");
    if (k === "p" && !e.shiftKey && !e.ctrlKey && !e.metaKey) {
      // P drops a point (only while flying; in preview mode there is nothing to add to)
      e.preventDefault();
      if (!editing) return hudFlash("Turn on Edit (M) to add chapters");
      if (mode === "tour") {
        // Works straight from the tour view: captures the camera as it is right now (including any look-around
        // from dragging) at the playhead, pauses, and clears the look offset since it is baked into the point.
        playing = false;
        $("playBtn").textContent = "▶";
        addWaypoint();
        lookYaw = lookPitch = 0;
        return;
      }
      addWaypoint();
      return;
    }
    if (k === "p") {
      if (!curve) return;
      setMode("tour");
      tourU = tourTarget = 0;
      playing = true;
      $("playBtn").textContent = "❚❚";
      return;
    }
    if (k === "x") return downloadPath();
  }
  if (mode === "tour") {
    if (k === " ") {
      e.preventDefault();
      togglePlay();
    }
    if (["arrowdown", "arrowright", "pagedown"].includes(k)) {
      tourTarget = clamp(tourTarget + 0.02, 0, 1);
      playing = false;
    }
    if (["arrowup", "arrowleft", "pageup"].includes(k)) {
      tourTarget = clamp(tourTarget - 0.02, 0, 1);
      playing = false;
    }
  }
});
window.addEventListener("keyup", (e) => keys.delete(e.key.toLowerCase()));
window.addEventListener("blur", () => { keys.clear(); resetStick(); });

/* ---- touch controls for free roam: left stick moves, drag anywhere else to look, Up / Down buttons ---- */
const joy = { x: 0, y: 0, mag: 0 };
const padEl = $("pad"), stickEl = $("stick");
function resetStick() {
  joy.x = joy.y = joy.mag = 0;
  if (stickEl) { stickEl.style.transform = "translate(-50%,-50%)"; padEl.classList.remove("fast"); }
}
if (padEl) {
  let padId = null;
  const move = (e) => {
    const r = padEl.getBoundingClientRect();
    const R = r.width / 2 - 26;
    let dx = e.clientX - (r.left + r.width / 2), dy = e.clientY - (r.top + r.height / 2);
    const len = Math.hypot(dx, dy);
    if (len > R) { dx = (dx / len) * R; dy = (dy / len) * R; }
    joy.x = dx / R;
    joy.y = dy / R;
    joy.mag = Math.min(1, Math.hypot(joy.x, joy.y));
    stickEl.style.transform = "translate(calc(-50% + " + dx + "px), calc(-50% + " + dy + "px))";
    padEl.classList.toggle("fast", joy.mag > 0.95);
  };
  padEl.addEventListener("pointerdown", (e) => {
    padId = e.pointerId;
    try { padEl.setPointerCapture(e.pointerId); } catch {}
    move(e);
  });
  padEl.addEventListener("pointermove", (e) => { if (e.pointerId === padId) move(e); });
  const end = (e) => { if (e.pointerId === padId) { padId = null; resetStick(); } };
  padEl.addEventListener("pointerup", end);
  padEl.addEventListener("pointercancel", end);
  for (const [id, key] of [["upBtn", "e"], ["dnBtn", "q"]]) {
    const b = $(id);
    if (!b) continue;
    b.addEventListener("pointerdown", (e) => { e.preventDefault(); try { b.setPointerCapture(e.pointerId); } catch {} keys.add(key); b.classList.add("held"); });
    const up = () => { keys.delete(key); b.classList.remove("held"); };
    b.addEventListener("pointerup", up);
    b.addEventListener("pointercancel", up);
  }
  // leaving free fly mid-touch must not leave the camera drifting
  new MutationObserver(resetStick).observe(document.body, { attributes: true, attributeFilter: ["data-mode"] });
}

window.addEventListener("resize", fitCanvas);
if (window.ResizeObserver) new ResizeObserver(fitCanvas).observe(canvas);
fitCanvas();

/* ------------------------------------------------------------------ *
 *  UI
 * ------------------------------------------------------------------ */
function togglePlay() {
  if (!curve) return;
  if (!playing && tourTarget >= 0.999) tourU = tourTarget = 0;
  playing = !playing;
  $("playBtn").textContent = playing ? "❚❚" : "▶";
  // editor: pausing hands the camera back to you, right where the preview stopped, so you can keep flying and editing
  if (AUTHOR && !preview && !playing && mode === "tour") setMode("free");
}
let overBar = false;
$("ui").addEventListener("pointerenter", () => (overBar = true));
$("ui").addEventListener("pointerleave", () => (overBar = false));
$("playBtn").addEventListener("click", () => {
  if (mode !== "tour") setMode("tour", false, true);
  togglePlay();
});
$("modeBtn").addEventListener("click", () => {
  if (mode === "tour") {
    setMode("free");
  } else {
    if (curve) setMode("tour");
  }
});
$("vPlay").addEventListener("click", () => $("playBtn").click());
$("vReset").addEventListener("click", () => $("resetBtn").click());
$("vPrev").addEventListener("click", () => vtlStep(-1));
$("vNext").addEventListener("click", () => vtlStep(1));
$("vtl").querySelector(".vin").addEventListener("pointerenter", () => (overBar = true));
$("vtl").querySelector(".vin").addEventListener("pointerleave", () => (overBar = false));
{
  const vin = $("vtl").querySelector(".vin"), hot = $("vHot");
  const enter = (e) => { if (e.pointerType === "mouse") { vtl.hover = true; vtlWake(); } };
  const leave = (e) => { if (e.pointerType === "mouse") { vtl.hover = false; vtlWake(700); } };
  hot.addEventListener("pointerenter", enter);
  vin.addEventListener("pointerenter", enter);
  vin.addEventListener("pointerleave", leave);
  const touch = (e) => { if (e.pointerType !== "mouse") vtlWake(4000); };
  hot.addEventListener("pointerdown", touch);
  vin.addEventListener("pointerdown", touch);
  vin.addEventListener("pointerup", touch);
  $("vtl").addEventListener("focusin", () => vtlWake(4000));
}
{
  // press and drag along the line to scrub; a plain click on the line jumps there; a click on a dot jumps to that chapter
  let drag = null;
  const scrub = (x) => {
    if (mode !== "tour" || !vtl.mk.length) return;
    tourTarget = vtlU(x);
    playing = false;
    $("playBtn").textContent = "\u25B6";
  };
  $("vTrack").addEventListener("pointerdown", (e) => { if (e.button === 0) drag = { sx: e.clientX, moved: false }; });
  window.addEventListener("pointermove", (e) => {
    if (!drag || (!drag.moved && Math.abs(e.clientX - drag.sx) < 6)) return;
    drag.moved = true;
    scrub(e.clientX);
  });
  const endDrag = () => {
    if (drag && drag.moved) { vtlSuppress = true; setTimeout(() => (vtlSuppress = false), 0); vtlWake(4000); }
    drag = null;
  };
  window.addEventListener("pointerup", endDrag);
  window.addEventListener("pointercancel", endDrag);
  $("vTrack").addEventListener("click", (e) => { if (vtlSuppress || e.target.closest(".vmk")) return; seekTo(vtlU(e.clientX)); });
}
{
  // first movement in a mode folds the control hint into the "?" button
  const hintOn = () => true; // author mode follows the same rules as the live site
  document.body.classList.add("moved-tour"); // tour mode starts with just the "?"; the hint text stays tucked behind it
  const moved = () => { if (hintOn()) document.body.classList.add("moved-" + mode); };
  const inUi = (t) => t && t.closest && t.closest("#vtl, #ui, #hint, #hintQ, #author, #colPanel, #pad, #vert");
  window.addEventListener("wheel", (e) => { if (!inUi(e.target)) moved(); }, { passive: true });
  window.addEventListener("keydown", (e) => { if (["w", "a", "s", "d", "q", "e", "arrowup", "arrowdown", "arrowleft", "arrowright"].includes(e.key.toLowerCase()) && !e.ctrlKey && !e.metaKey && !e.altKey) moved(); });
  let dragFrom = null;
  const q = $("hintQ"), body = document.body;
  let pinned = false;
  const open = (on) => { body.classList.toggle("hint-open", on); q.setAttribute("aria-expanded", on ? "true" : "false"); };
  const phone = matchMedia("(max-width:640px), (pointer:coarse)"); // phones have no hover: the "?" is a plain toggle there
  // on phones, moving (left stick, Up / Down, or a drag to look) sends an open hint back to the plain "?"
  const tuck = () => { if (phone.matches && hintOn() && pinned) { pinned = false; body.classList.remove("hint-pinned"); q.setAttribute("aria-label", "Show controls"); open(false); } };
  window.addEventListener("pointerdown", (e) => { dragFrom = inUi(e.target) && !e.target.closest("#pad, #vert") ? null : { x: e.clientX, y: e.clientY }; if (e.target.closest && e.target.closest("#pad, #vert")) tuck(); });
  window.addEventListener("pointermove", (e) => { if (dragFrom && e.buttons && Math.hypot(e.clientX - dragFrom.x, e.clientY - dragFrom.y) > 5) { moved(); tuck(); dragFrom = null; } });
  window.addEventListener("pointerup", () => (dragFrom = null));
  // hover shows the hint until the pointer leaves; a click or tap pins it open until the "?" is clicked or tapped again
  q.addEventListener("pointerenter", (e) => { if (e.pointerType === "mouse" && !phone.matches) open(true); });
  q.addEventListener("pointerleave", (e) => { if (e.pointerType === "mouse" && !phone.matches && !pinned) open(false); });
  q.addEventListener("click", () => {
    pinned = !pinned;
    body.classList.toggle("hint-pinned", pinned); // pinned open: the "?" turns into an X that closes it
    q.setAttribute("aria-label", pinned ? "Hide controls" : "Show controls");
    open(pinned || (!phone.matches && q.matches(":hover")));
  });
  q.addEventListener("blur", () => { if (!pinned) open(false); });
}
$("slider").addEventListener("input", (e) => {
  tourTarget = Number(e.target.value) / 1000;
  playing = false;
  $("playBtn").textContent = "▶";
});

function resetView() {
  if (mode === "tour") {
    tourU = tourTarget = 0;
    playing = false;
    lookYaw = lookPitch = 0;
    $("playBtn").textContent = "▶";
    $("slider").value = 0;
    if (REVEAL.on) snapTour(0);   // put the camera at the start right away, so the reveal starts from there
  } else {
    const w = pathData.waypoints[0];
    if (w) {
      camera.position.set(...w.p);
      camera.quaternion.set(...w.q);
    } else {
      camera.position.copy(defaultStart.p);
      camera.quaternion.copy(defaultStart.q);
    }
    syncYawPitchFromCamera();
    vel.set(0, 0, 0);
  }
  revealRestart();   // with the reveal on, going back to the start replays it (and the tour follows at the set point)
  hudFlash("Back to the start");
}
$("resetBtn").addEventListener("click", resetView);
// keep keyboard focus off buttons so Space never "clicks" them
document.addEventListener("click", (e) => {
  if (e.target instanceof HTMLButtonElement) e.target.blur();
});

function addWaypoint() {
  const wp = {
    p: camera.position.toArray().map((v) => +v.toFixed(5)),
    q: camera.quaternion.toArray().map((v) => +v.toFixed(6)),
  };
  // If the playhead sits between two points, the new point goes between them (and takes that time on the timeline);
  // otherwise it goes after the selected point, or at the end.
  const wps = pathData.waypoints, EPS = 0.002;
  let between = -1;
  if (curve && wpT.length >= 2) {
    for (let j = 0; j < wpT.length - 1; j++) {
      if (tourTarget > wpT[j] + EPS && tourTarget < wpT[j + 1] - EPS) {
        between = j;
        break;
      }
    }
  }
  if (between >= 0) {
    wp.t = +tourTarget.toFixed(4);
    wps.splice(between + 1, 0, wp);
    selected = between + 1;
    hudFlash("Added as chapter " + (between + 2) + " · between " + (between + 1) + " and " + (between + 3));
  } else if (selected >= 0) {
    // a point is selected: slot the new one in right after it
    wps.splice(selected + 1, 0, wp);
    selected += 1;
  } else {
    wps.push(wp);
  }
  save();
  rebuildPath();
}

// copy / cut / paste of a point (author mode). Paste drops the copy where the camera is now (keeping its look direction
// and curve handle); Ctrl+Shift+V pastes it back at its original spot.
let pointClip = null;
function clipboardOp(k, inPlace) {
  const wps = pathData.waypoints;
  if (k === "c" || k === "x") {
    if (selected < 0 || !wps[selected]) return hudFlash("Select a chapter first");
    pointClip = JSON.parse(JSON.stringify(wps[selected]));
    delete pointClip.t;
    try { navigator.clipboard?.writeText(JSON.stringify(pointClip)); } catch {}
    if (k === "c") return hudFlash("Copied chapter " + (selected + 1) + " · Ctrl+V to paste");
    wps.splice(selected, 1);
    selected = Math.min(selected, wps.length - 1);
    save();
    rebuildPath();
    if (!curve && mode === "tour") setMode("free");
    return hudFlash("Cut chapter · Ctrl+V to paste");
  }
  if (!pointClip) return hudFlash("Nothing copied yet");
  const w = JSON.parse(JSON.stringify(pointClip));
  if (!inPlace && mode === "free") w.p = camera.position.toArray().map((v) => +v.toFixed(5));
  const at = selected >= 0 ? selected + 1 : wps.length;
  wps.splice(at, 0, w);
  selected = at;
  save();
  rebuildPath();
  hudFlash("Pasted as chapter " + (at + 1) + (inPlace || mode !== "free" ? " (original spot)" : " (at the camera)"));
}

function viewFrom(i) {
  const w = pathData.waypoints[i];
  if (!w) return;
  if (mode === "tour") setMode("free");
  camera.position.set(...w.p);
  camera.quaternion.set(...w.q);
  syncYawPitchFromCamera();
  vel.set(0, 0, 0);
  hudFlash("Viewing from chapter " + (i + 1));
}

function cycleOrientation() {
  const old = ORIENTATIONS[pathData.orientation];
  pathData.orientation = (pathData.orientation + 1) % ORIENTATIONS.length;
  const next = ORIENTATIONS[pathData.orientation];
  mesh.quaternion.copy(next);
  // keep existing waypoints glued to the splat
  const delta = next.clone().multiply(old.clone().invert());
  pathData.waypoints = pathData.waypoints.map((w) => {
    const p = new THREE.Vector3(...w.p).applyQuaternion(delta);
    const q = delta.clone().multiply(new THREE.Quaternion(...w.q));
    const out = { p: p.toArray(), q: q.toArray() };
    if (w.t != null) out.t = w.t;
    if (w.h) out.h = new THREE.Vector3(...w.h).applyQuaternion(delta).toArray();
    if (w.hb) out.hb = new THREE.Vector3(...w.hb).applyQuaternion(delta).toArray();
    if (w.v != null) out.v = w.v;
    if (w.vb != null) out.vb = w.vb;
    if (w.io != null) out.io = w.io;
    if (w.ii != null) out.ii = w.ii;
    return out;
  });
  save();
  rebuildPath();
  buildFloor();
  hudFlash("Orientation " + (pathData.orientation + 1) + " / " + ORIENTATIONS.length);
}

function downloadPath() {
  const blob = new Blob([JSON.stringify(pathData, null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "path.json";
  a.click();
  URL.revokeObjectURL(a.href);
  hudFlash("Saved path.json to your Downloads folder");
}

let flashTimer = 0;
// Keep the notice from ever sitting on top of other on-screen UI: start at the top edge and, if it would touch anything, drop it onto the next free line below.
const FLASH_AVOID = ["ptsRow", "title", "hint", "hintQ", "author", "pts", "ctPanel", "colPanel", "pacePanel", "speedPanel", "erasePanel", "coords", "pip", "pipChip"];
function placeFlash(el) {
  const GAP = 8, w = el.offsetWidth, h = el.offsetHeight, left = (innerWidth - w) / 2, right = left + w;
  const boxes = [];
  for (const id of FLASH_AVOID) {
    const o = document.getElementById(id);
    if (!o || o.hidden) continue;
    const cs = getComputedStyle(o);
    if (cs.display === "none" || cs.visibility === "hidden" || +cs.opacity < 0.05) continue;
    const r = o.getBoundingClientRect();
    if (r.width < 2 || r.height < 2 || r.right <= left - GAP || r.left >= right + GAP) continue; // not beside the notice's column
    boxes.push(r);
  }
  boxes.sort((a, b) => a.top - b.top);
  let top = 18;
  for (let moved = true, n = 0; moved && n < 12; n++) {
    moved = false;
    for (const r of boxes) if (r.top < top + h + GAP && r.bottom > top - GAP) { top = r.bottom + GAP; moved = true; }
  }
  el.style.top = top + "px";
}
function hudFlash(msg) {
  const el = $("flash");
  el.textContent = msg;
  placeFlash(el);
  el.classList.add("show");
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => el.classList.remove("show"), 2200);
}

function updateHud() {
  const n = pathData.waypoints.length;
  document.body.classList.toggle("has-path", !!curve);
  if (!AUTHOR) return;
  $("author").hidden = preview || helpHidden;
  $("count").textContent = n + (n === 1 ? " chapter" : " chapters");
  $("modeLabel").textContent = mode === "tour" ? "previewing" : "free fly";
}

/* ------------------------------------------------------------------ *
 *  Frame loop
 * ------------------------------------------------------------------ */
let last = performance.now();
let tourOver = false;
let lastLook = 0;
function frame(now) {
  const dt = Math.min((now - last) / 1000, 0.1);
  last = now;
  revealTick(dt);

  if (mode === "free") {
    const s = baseSpeed() * speedMul * (keys.has("shift") ? 3 : 1);
    const wish = new THREE.Vector3();
    const fwd = new THREE.Vector3(0, 0, -1).applyQuaternion(camera.quaternion);
    const right = new THREE.Vector3(1, 0, 0).applyQuaternion(camera.quaternion);
    if (keys.has("w")) wish.add(fwd);
    if (keys.has("s")) wish.sub(fwd);
    if (keys.has("d")) wish.add(right);
    if (keys.has("a")) wish.sub(right);
    if (keys.has("e")) wish.y += 1;
    if (keys.has("q")) wish.y -= 1;
    if (wish.lengthSq() > 0) wish.normalize().multiplyScalar(s);
    if (joy.mag > 0.08) {
      // touch stick: analog speed, push to the rim to sprint; Up / Down buttons still work through the keys set
      const jv = new THREE.Vector3().addScaledVector(fwd, -joy.y).addScaledVector(right, joy.x);
      jv.multiplyScalar(s * (joy.mag > 0.95 ? 1.8 : 1));
      jv.y += wish.y;
      wish.copy(jv);
    }
    vel.lerp(wish, 1 - Math.exp(-dt * 10));
    {
      const nx = camera.position.x + vel.x * dt, nz = camera.position.z + vel.z * dt;
      walkTo(camera.position, nx, nz);
      camera.position.y += vel.y * dt;
    }
    if (GROUND.on && floorGrid) {
      const minY = floorAt(camera.position.x, camera.position.z) + clearance;
      if (camera.position.y < minY) {
        camera.position.y += (minY - camera.position.y) * Math.min(1, dt * 15);
        if (vel.y < 0) vel.y = 0;
      }
    }
    if (chapterEls.length) updateNowFree(camera.position);
  } else if (curve) {
    if (glide && tourTarget !== glide.last) glide = null; // the user scrubbed or scrolled: hand control back
    if (glide) {
      glide.t += dt;
      const x = Math.min(1, glide.t / glide.dur);
      const e = x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2; // easeInOutCubic
      tourTarget = tourU = glide.from + (glide.to - glide.from) * e;
      glide.last = tourTarget;
      if (x >= 1) glide = null;
    } else if (playing) {
      tourTarget = Math.min(1, tourTarget + dt / Math.max(pathData.duration, 5));
      if (tourTarget >= 1) {
        playing = false;
        $("playBtn").textContent = "▶";
        if (AUTHOR && !preview) setMode("free"); // editor: at the end of the preview you are free to fly again
      }
    }
    tourU += (tourTarget - tourU) * (1 - Math.exp(-dt * (playing && !glide ? 40 : 4))); // while playing, follow the timeline closely: lag is what makes a camera feel like it sways
    samplePathT(tourU, _p, _pq);
    camera.position.copy(_p);
    if (drag) lastLook = now;
    else if (now - lastLook > 3500) {
      // hold wherever the visitor looked; drift back to the path's own heading only after a few idle seconds
      const k = Math.exp(-dt * 0.9);
      lookYaw *= k;
      lookPitch *= k;
    }
    _off.setFromEuler(euler.set(lookPitch, lookYaw, 0, "YXZ"));
    _tq.copy(_pq).multiply(_off);
    camera.quaternion.slerp(_tq, 1 - Math.exp(-dt * (playing && !glide ? 40 : 6)));
    if (chapterEls.length) { updateNow(tourU); updateVtl(tourU); }
    const over = tourTarget >= 0.999 && tourU >= 0.99;
    if (over !== tourOver) { tourOver = over; document.body.classList.toggle("ended", over); } // phones show Restart only once the tour is over
    if (document.activeElement !== $("slider")) $("slider").value = Math.round(tourTarget * 1000);
    $("slider").style.setProperty("--p", $("slider").value / 10 + "%");
    if (AUTHOR) { setClock(fmtT(tourU * pathData.duration), pathData.duration); setPlayhead(tourU); }
  }

  if (AUTHOR && mode !== "tour") setClock(fmtT(tlU * pathData.duration), pathData.duration); // flying: the clock shows the playhead time
  if (AUTHOR) {
    // hide the route decorations while previewing so they do not clutter the shot
    boxTick();
    penTick();
    const showPath = motionOn && mode !== "tour" && !preview && !eraseOn; // the path and numbered chapters in the scene only show in Motion
    markers.visible = showPath;
    if (pathLine) pathLine.visible = showPath;
    // keep number labels a steady size on screen, near or far
    for (const m of markers.children) {
      if (!m.isSprite) continue;
      const d = camera.position.distanceTo(m.position);
      const sc = clamp(d * 0.05, diag * 0.004, diag * 0.06) * (m.userData.k || 1);
      m.scale.set(sc, sc, 1);
    }
  }

  renderer.clear();
  renderer.render(scene, camera);
  if (AUTHOR && !preview) {
    renderer.clearDepth();
    renderer.render(overlay, camera);
    updateAuthorAids();
    if (speedOn && (speedDirty || speedLast !== tourTarget)) drawSpeed();
  } else if (AUTHOR) {
    // visitor preview: none of the author aids except the coordinates (no camera preview window or its Show button)
    updateCoords(); // the coordinates stay on screen in preview
    $("pip").hidden = true;
    $("pipChip").hidden = true;
    if (eraseOn) setErase(false);
  }
}

/* Author aids: live coordinates, and a window showing the selected point as the tour will actually show it. */
const pipCam = new THREE.PerspectiveCamera(camera.fov, 16 / 9, 0.01, 1000);
const _pipP = new THREE.Vector3(), _pipQ = new THREE.Quaternion(), _pipE = new THREE.Euler(0, 0, 0, "YXZ");
/* ---- Select and delete splats (works like SuperSplat): select with Click or Brush, selected splats turn yellow, press Delete to remove them ---- */
// Deleted spots are saved to erase.json, and serve.mjs removes those splats from the splat file in your folder (the original is kept as <name>.original.spz).
const eraseList = []; // deleted spots { p:[x,y,z] (world), r }
const selList = [];   // the current selection, not deleted yet { p, r }
if (AUTHOR) {
  const ej = await fetchJSON("/__erase-file?splat=" + encodeURIComponent(splatName()), null); // the marks for THIS splat only
  if (ej && Array.isArray(ej.spheres)) for (const e of ej.spheres) eraseList.push(e.t === "box" || e.t === "sphere" ? { t: e.t, c: e.c.slice(), s: e.s.slice(), yaw: e.yaw || 0, ...(e.pitch || e.roll ? { pitch: e.pitch || 0, roll: e.roll || 0 } : {}) } : { p: e.p.slice(), r: e.r });
}
let savedJson = JSON.stringify(eraseList); // what erase.json holds right now; anything different is an unsaved draft
const eraseDirty = () => JSON.stringify(eraseList) !== savedJson;
let eraseOn = false, merging = false; // merging: the same box tool, shown on its own as "Merge"
let eraseEdit = null; // SplatEdit holding the deleted spots (transparent balls = live preview of the removal)
let selEdit = null;   // SplatEdit holding the selection (balls that paint the splats inside yellow)
const SEL_COLOR = new THREE.Color(1, 0.78, 0.1);
const WORLD_UP = new THREE.Vector3(0, 1, 0);
function boxSdf(e, color, opacity) { // a cube, or a sphere (an ellipsoid if you stretch it), with half sizes = the SDF scale, turned about the world up axis
  const round = e.t === "sphere" || e.shape === "sphere";
  const sdf = new SplatEditSdf({ type: round ? SplatEditSdfType.ELLIPSOID : SplatEditSdfType.BOX, color, opacity, radius: 0 });
  sdf.scale.set(e.s[0] / 2, e.s[1] / 2, e.s[2] / 2);
  sdf.position.copy(mesh.worldToLocal(new THREE.Vector3().fromArray(e.c)));
  sdf.quaternion.copy(mesh.quaternion).invert().multiply(boxQuatOf(e));
  return sdf;
}
function ballSdf(e, color, opacity) {
  if (e.t === "box" || e.t === "sphere") return boxSdf(e, color, opacity);
  const sdf = new SplatEditSdf({ type: SplatEditSdfType.SPHERE, color, opacity, radius: e.r });
  sdf.position.copy(mesh.worldToLocal(new THREE.Vector3().fromArray(e.p)));
  return sdf;
}
function eraseEnsureEdit() {
  if (eraseEdit) return;
  eraseEdit = new SplatEdit({ rgbaBlendMode: SplatEditRgbaBlendMode.MULTIPLY, softEdge: 0, sdfSmooth: 0 });
  mesh.add(eraseEdit);
  selEdit = new SplatEdit({ rgbaBlendMode: SplatEditRgbaBlendMode.SET_RGB, softEdge: 0, sdfSmooth: 0 }); // after the deleted spots, so deleted splats stay hidden
  mesh.add(selEdit);
}
const boxState = { on: false, shape: "box", c: [0, 0, 0], s: [1, 1, 1], yaw: 0, pitch: 0, roll: 0 }; // the cube being placed (world coordinates, size in metres, turned: yaw about up, then pitch, then roll, in degrees)
// Pen (Merge): points clicked on the scene while tracing, then a flat outline on one plane that gets extended along its normal into a 3D shape
const penState = { drawing: [], closed: false, pts: [], n: [0, 1, 0], front: 0.25, back: 0.25 }; // front: metres toward the camera side of the outline, back: metres behind it
let penTick = () => {}, penRefresh = () => {}, penClear = () => {}, penClose = () => {}, penUndoPoint = () => {};
const PEN_HELP = "Click around the part you want. The first dot is white: click it (or press Enter) to close the outline. Backspace removes the last point, Esc starts over. Then drag the blue and red dots to extend the shape in front of and behind the outline, and drag the corner dots to adjust it.";
function prismBasis(n) { // two directions lying in the outline's plane
  const e1 = (Math.abs(n.y) < 0.9 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0)).cross(n).normalize();
  return [e1, n.clone().cross(e1)];
}
function prismTester(e) { // -> same shape as shapeTester: bounding box plus a test for "inside the outline, between back and front"
  const n = new THREE.Vector3().fromArray(e.n), o = new THREE.Vector3().fromArray(e.pts[0]), [e1, e2] = prismBasis(n), v = new THREE.Vector3();
  const poly = e.pts.map((p) => { v.fromArray(p).sub(o); return [v.dot(e1), v.dot(e2)]; });
  const bb = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
  for (const p of e.pts) for (const k of [e.front, -e.back]) for (let i = 0; i < 3; i++) { const c = p[i] + n.getComponent(i) * k; bb[i] = Math.min(bb[i], c); bb[i + 3] = Math.max(bb[i + 3], c); }
  return { box: bb, test(x, y, z) {
    const dx = x - o.x, dy = y - o.y, dz = z - o.z, d = dx * n.x + dy * n.y + dz * n.z;
    if (d < -e.back || d > e.front) return false;
    const px = dx * e1.x + dy * e1.y + dz * e1.z, py = dx * e2.x + dy * e2.y + dz * e2.z;
    let inside = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const a = poly[i], b = poly[j];
      if (a[1] > py !== b[1] > py && px < ((b[0] - a[0]) * (py - a[1])) / (b[1] - a[1]) + a[0]) inside = !inside;
    }
    return inside;
  } };
}
const penShape = () => ({ t: "prism", pts: penState.pts, n: penState.n, front: penState.front, back: penState.back });
const penReady = () => tool === "pen" && penState.closed;
const _beul = new THREE.Euler();
const boxQuatOf = (e) => new THREE.Quaternion().setFromEuler(_beul.set(((e.pitch || 0) * Math.PI) / 180, ((e.yaw || 0) * Math.PI) / 180, ((e.roll || 0) * Math.PI) / 180, "YXZ")); // the shape's turn as a rotation
let tool = "brush", boxNode = null, boxMode = "move"; // boxMode: what the handles do, "move" or "size"
// How many splats ("points") sit inside the current selection. World positions are read once, then each count only looks at
// splats inside the selection's bounding box, and skips ones already inside a deleted area.
let _wpos = null, _cntTimer = 0;
function splatWorldPositions() {
  if (_wpos) return _wpos;
  mesh.updateMatrixWorld(true);
  const out = new Float32Array(mesh.numSplats * 3), v = new THREE.Vector3(), M = mesh.matrixWorld;
  mesh.forEachSplat((i, c) => { v.copy(c).applyMatrix4(M); out[i * 3] = v.x; out[i * 3 + 1] = v.y; out[i * 3 + 2] = v.z; });
  return (_wpos = out);
}
function shapeTester(e) { // -> (x,y,z) => inside this shape?, plus its world bounding box
  if (e.t === "prism") return prismTester(e);
  if (e.t === "box" || e.t === "sphere") {
    const q = boxQuatOf(e).invert(), v = new THREE.Vector3();
    const h = [e.s[0] / 2, e.s[1] / 2, e.s[2] / 2], round = e.t === "sphere", R = Math.hypot(h[0], h[1], h[2]);
    return { box: [e.c[0] - R, e.c[1] - R, e.c[2] - R, e.c[0] + R, e.c[1] + R, e.c[2] + R], test(x, y, z) {
      v.set(x - e.c[0], y - e.c[1], z - e.c[2]).applyQuaternion(q);
      const a = v.x / h[0], b = v.y / h[1], c = v.z / h[2];
      return round ? a * a + b * b + c * c <= 1 : Math.abs(a) <= 1 && Math.abs(b) <= 1 && Math.abs(c) <= 1;
    } };
  }
  const r2 = e.r * e.r;
  return { box: [e.p[0] - e.r, e.p[1] - e.r, e.p[2] - e.r, e.p[0] + e.r, e.p[1] + e.r, e.p[2] + e.r], test(x, y, z) {
    const dx = x - e.p[0], dy = y - e.p[1], dz = z - e.p[2]; return dx * dx + dy * dy + dz * dz <= r2;
  } };
}
function countSelected() {
  const el = $("eraseCount"), shapes = [...selList];
  if (boxState.on) shapes.push({ t: boxState.shape === "sphere" ? "sphere" : "box", c: boxState.c, s: boxState.s, yaw: boxState.yaw, pitch: boxState.pitch, roll: boxState.roll });
  if (penReady()) shapes.push(penShape());
  if (!shapes.length) { el.textContent = "0 points selected"; return; }
  const P = splatWorldPositions(), sel = shapes.map(shapeTester), gone = eraseList.map(shapeTester), N = P.length / 3;
  let n = 0;
  for (let i = 0; i < N; i++) {
    const x = P[i * 3], y = P[i * 3 + 1], z = P[i * 3 + 2];
    let hit = false;
    for (const s of sel) { const b = s.box; if (x >= b[0] && x <= b[3] && y >= b[1] && y <= b[4] && z >= b[2] && z <= b[5] && s.test(x, y, z)) { hit = true; break; } }
    if (!hit) continue;
    let dead = false;
    for (const g of gone) { const b = g.box; if (x >= b[0] && x <= b[3] && y >= b[1] && y <= b[4] && z >= b[2] && z <= b[5] && g.test(x, y, z)) { dead = true; break; } }
    if (!dead) n++;
  }
  el.textContent = n.toLocaleString() + " point" + (n === 1 ? "" : "s") + " selected";
}
function updateCount() {
  const n = selList.length;
  $("eraseCount").textContent = n || boxState.on || penReady() ? "Counting…" : "0 points selected";
  clearTimeout(_cntTimer); _cntTimer = setTimeout(countSelected, 140); // wait until you stop dragging
  $("eraseClear").title = eraseList.length ? "Put every deleted spot back (" + eraseList.length + " deleted area" + (eraseList.length === 1 ? "" : "s") + " so far)" : "Put every deleted spot back";
  $("eraseDelete").disabled = !n && !boxState.on;
  $("mergeCopy").disabled = !boxState.on && !penReady();
}
function drawBox() { // the cube's yellow preview: only this one node is replaced, so dragging it stays quick
  eraseEnsureEdit();
  if (boxNode) { selEdit.remove(boxNode); boxNode = null; }
  if (boxState.on) { boxNode = boxSdf(boxState, SEL_COLOR, 1); selEdit.add(boxNode); }
  updateCount();
}
function drawSel() {
  eraseEnsureEdit();
  for (const c of [...selEdit.children]) selEdit.remove(c);
  boxNode = null;
  for (const e of selList) selEdit.add(ballSdf(e, SEL_COLOR, 1));
  if (boxState.on) { boxNode = boxSdf(boxState, SEL_COLOR, 1); selEdit.add(boxNode); }
  updateCount();
}
function drawErase(initial = false) {
  eraseEnsureEdit();
  for (const c of [...eraseEdit.children]) eraseEdit.remove(c);
  for (const e of eraseList) eraseEdit.add(ballSdf(e, new THREE.Color(1, 1, 1), 0));
  updateCount();
  if (AUTHOR && !initial) draftChanged();
}
// Every change saves itself about a second later (erase.json, then the splat file). The server keeps a dated copy of each previous
// version, so an accidental delete can be undone with Ctrl+Z, or later from "Earlier saves".
let eraseTimer = 0;
let loadBackups = () => {}; // filled in when the panel is wired up (it lives in a different block)
function draftChanged() {
  if (!eraseDirty()) { $("eraseMsg").textContent = ""; return; }
  $("eraseMsg").textContent = "Saving...";
  clearTimeout(eraseTimer);
  eraseTimer = setTimeout(saveErase, 900);
}
window.addEventListener("beforeunload", (e) => { if (AUTHOR && eraseDirty()) { e.preventDefault(); e.returnValue = ""; } }); // only in the second before a save lands
const eraseRay = new THREE.Raycaster();
// undo / redo: snapshots of the selection and the deleted list (Ctrl+Z / Ctrl+Y while the eraser is open)
const eUndo = [], eRedo = [];
const eraseSnap = () => ({ sel: selList.map((x) => ({ ...x })), del: eraseList.map((x) => ({ ...x })), box: boxState.on ? { shape: boxState.shape, c: boxState.c.slice(), s: boxState.s.slice(), yaw: boxState.yaw, pitch: boxState.pitch, roll: boxState.roll } : null });
function pushUndo() { eUndo.push(eraseSnap()); if (eUndo.length > 100) eUndo.shift(); eRedo.length = 0; }
function restoreSnap(s) {
  const delChanged = JSON.stringify(s.del) !== JSON.stringify(eraseList);
  selList.length = 0; selList.push(...s.sel);
  eraseList.length = 0; eraseList.push(...s.del);
  boxState.on = !!s.box;
  if (s.box) Object.assign(boxState, { shape: s.box.shape || "box", c: s.box.c.slice(), s: s.box.s.slice(), yaw: s.box.yaw, pitch: s.box.pitch || 0, roll: s.box.roll || 0 });
  boxApply(); boxInputs();
  drawSel();
  if (delChanged) drawErase();
}
function eraseStep(dir) {
  const from = dir < 0 ? eUndo : eRedo, to = dir < 0 ? eRedo : eUndo;
  if (!from.length) return hudFlash(dir < 0 ? "Nothing to undo" : "Nothing to redo");
  to.push(eraseSnap());
  restoreSnap(from.pop());
}
function deleteSelection() {
  if (merging) return;
  if (!selList.length && !boxState.on) return hudFlash("Nothing selected. Paint some splats or place the box first");
  pushUndo();
  const n = selList.length, hadBox = boxState.on;
  eraseList.push(...selList);
  if (hadBox) eraseList.push({ t: boxState.shape === "sphere" ? "sphere" : "box", c: boxState.c.slice(), s: boxState.s.slice(), yaw: boxState.yaw, ...(boxState.pitch || boxState.roll ? { pitch: boxState.pitch, roll: boxState.roll } : {}) });
  selList.length = 0;
  boxState.on = false;
  boxApply();
  drawSel();
  drawErase();
  $("eraseMsg").textContent = "Deleted " + (n ? n + " selected spot" + (n === 1 ? "" : "s") : "") + (n && hadBox ? " and " : "") + (hadBox ? (boxState.shape === "sphere" ? "the sphere contents" : "the box contents") : "") + ".";
}
function selectNone() {
  if (!selList.length && !boxState.on) return;
  pushUndo();
  selList.length = 0;
  boxState.on = false;
  boxApply();
  drawSel();
}
async function saveErase() {
  const snap = JSON.stringify(eraseList);
  const body = JSON.stringify({ splat: splatName(), note: "world coordinates; splat file x,y,z = world x,-z,y (for orientation 3)", orientation: pathData.orientation, spheres: eraseList });
  try {
    const r = await fetch("/__erase", { method: "POST", headers: { "Content-Type": "application/json" }, body });
    if (r.status === 400) { $("eraseMsg").textContent = "Couldn't save: " + (await r.text()); return; }
    if (!r.ok) throw new Error(r.status);
    savedJson = snap; loadBackups();
    $("eraseMsg").textContent = "Saved. Updating the splat file...";
    if (eraseDirty()) draftChanged(); // something changed while saving
    for (let i = 0; i < 120; i++) {
      await new Promise((ok) => setTimeout(ok, 1500));
      const st = await fetch("/__bake-status", { cache: "no-store" }).then((x) => x.json());
      if (st.state === "done") return ($("eraseMsg").textContent = st.file + " updated (" + st.removed.toLocaleString() + " splats removed). Reload to see it.");
      if (st.state === "error") return ($("eraseMsg").textContent = "Saved to erase.json, but updating the splat file failed: " + st.error + (/reading '/.test(st.error) ? ". This usually means the server is still running the old version: close it and re-run start-author.bat. Your deletions are saved and will apply then." : ""));
    }
  } catch {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([body], { type: "application/json" }));
    a.download = "erase.json";
    a.click(); savedJson = snap;
    $("eraseMsg").textContent = "Server can't save: downloaded erase.json instead. Close and re-run start-author.bat.";
  }
}
if (eraseList.length) drawErase(true);
/* ---- Rings and Dots: find single splats ---- */
// Rings draws each splat as an outline in its own colour, Dots as a small solid dot at its centre; both can be on together. Both show even nearly
// invisible splats, which is how stray ones hide. Done by adding a few lines to Spark's fragment shader only while a view is on.
const RING_GLSL = `    if (ringMode > 0.5) {
        float rr = sqrt(z2) / adjustedStdDev;
        float px = max(length(fwidth(vSplatUv)), 1e-6);
        bool keep = false;
        if (ringMode < 1.5 || ringMode > 2.5) {
            float w = max(fwidth(rr) * 1.6 * ringSize, 0.07 * ringSize);
            keep = rr >= 1.0 - w;
        }
        if (ringMode > 1.5 && sqrt(z2) <= 2.2 * px * ringSize) keep = true;
        if (!keep) discard;
        if (vRgba.a < minAlpha) discard;
        rgba.a = clamp(vRgba.a, 0.5, 1.0);
    }
    `;
let eraseRings = false, eraseDots = false, brushOn = true, selRemoveMode = false, ringFS = null, ringSize = 1;
const baseFS = spark.material.fragmentShader, baseMinPx = spark.minPixelRadius;
function applyView() {
  const v = (eraseRings ? 1 : 0) + (eraseDots ? 2 : 0);
  if (v && ringFS === null) {
    const fs = baseFS.replace("uniform float falloff;", "uniform float falloff;\nuniform float ringMode;\nuniform float ringSize;");
    const hook = "if (rgba.a < minAlpha) {";
    ringFS = fs !== baseFS && fs.includes(hook) ? fs.replace(hook, RING_GLSL + hook) : false;
  }
  if (v && !ringFS) { hudFlash("Ring view isn't available with this version of the renderer"); eraseRings = eraseDots = false; return applyView(); }
  const mat = spark.material;
  (mat.uniforms.ringMode ??= { value: 0 }).value = v;
  (mat.uniforms.ringSize ??= { value: 1 }).value = ringSize;
  const want = v ? ringFS : baseFS;
  if (mat.fragmentShader !== want) { mat.fragmentShader = want; mat.needsUpdate = true; }
  spark.minPixelRadius = eraseDots ? 2.5 : baseMinPx; // dots need a few pixels to draw in
  $("viewRings").classList.toggle("on", eraseRings);
  $("viewDots").classList.toggle("on", eraseDots);
}
function setBrush() {} // the brush is the only tool now: left mouse paints, right mouse looks around
/* ---- Box: a cube you place in the scene; everything inside it is selected (yellow) until you press Delete ---- */
let boxObj = null;
const BOX_AXES = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]; // the six face handles; handle 6 (centre) moves the whole cube
const _bv = new THREE.Vector3();
function boxEnsureObj() {
  if (boxObj) return;
  boxObj = new THREE.Group();
  const g = new THREE.BoxGeometry(1, 1, 1);
  const edges = new THREE.LineSegments(new THREE.EdgesGeometry(g), new THREE.LineBasicMaterial({ color: 0xffc35c, depthTest: false, transparent: true }));
  const fill = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ color: 0xffc35c, transparent: true, opacity: 0.07, depthTest: false, depthWrite: false, side: THREE.DoubleSide }));
  fill.renderOrder = 997; edges.renderOrder = 998;
  boxObj.add(fill, edges);
  // the sphere version of the same gizmo: a soft ball with three outlines (shown instead of the cube when the Sphere tool is on)
  const sFill = new THREE.Mesh(new THREE.SphereGeometry(0.5, 32, 20), new THREE.MeshBasicMaterial({ color: 0xffc35c, transparent: true, opacity: 0.07, depthTest: false, depthWrite: false, side: THREE.DoubleSide }));
  const sEdges = new THREE.Group();
  const circ = []; for (let k = 0; k < 72; k++) circ.push(new THREE.Vector3(Math.cos((k / 72) * Math.PI * 2) * 0.5, Math.sin((k / 72) * Math.PI * 2) * 0.5, 0));
  const cg = new THREE.BufferGeometry().setFromPoints(circ), cm = new THREE.LineBasicMaterial({ color: 0xffc35c, depthTest: false, transparent: true });
  const c1 = new THREE.LineLoop(cg, cm), c2 = new THREE.LineLoop(cg, cm), c3 = new THREE.LineLoop(cg, cm);
  c2.rotation.x = Math.PI / 2; c3.rotation.y = Math.PI / 2;
  sEdges.add(c1, c2, c3);
  sFill.renderOrder = 997; sEdges.renderOrder = 998; c1.renderOrder = c2.renderOrder = c3.renderOrder = 998;
  boxObj.add(sFill, sEdges);
  boxObj.userData = { fill, edges, sFill, sEdges, handles: [] };
  const hg = new THREE.SphereGeometry(1, 14, 10);
  for (let i = 0; i < 7; i++) {
    const m = new THREE.Mesh(hg, new THREE.MeshBasicMaterial({ color: i === 6 ? 0xffffff : 0xffc35c, depthTest: false }));
    m.renderOrder = 1000; m.userData.h = i;
    boxObj.add(m); boxObj.userData.handles.push(m);
  }
  // move arrows (red X, green up, blue Z) along the cube's own axes, coming out of its + faces
  const AC = [0xff4d4d, 0x4dd96b, 0x4d8dff];
  boxObj.userData.arrows = [];
  boxObj.userData.arrowMeshes = [];
  for (let ax = 0; ax < 3; ax++) {
    const grp = new THREE.Group(), mat = new THREE.MeshBasicMaterial({ color: AC[ax], depthTest: false });
    const shaft = new THREE.Mesh(new THREE.CylinderGeometry(0.035, 0.035, 1, 8), mat), tip = new THREE.Mesh(new THREE.ConeGeometry(0.13, 0.32, 14), mat);
    shaft.position.y = 0.5; tip.position.y = 1.16;
    for (const m of [shaft, tip]) { m.renderOrder = 1000; m.userData.h = 7 + ax; grp.add(m); boxObj.userData.arrowMeshes.push(m); }
    grp.rotation.set(ax === 2 ? Math.PI / 2 : 0, 0, ax === 0 ? -Math.PI / 2 : 0); // +Y of the arrow points along the cube's axis
    boxObj.add(grp); boxObj.userData.arrows.push(grp);
  }
  // turn rings, one per axis of the cube: green turns it about its own up axis (like the up arrow), red tilts it forward / back (about X), blue leans it sideways (about Z).
  // A white nub on the green ring shows which way the cube faces.
  boxObj.userData.rings = [];
  for (const dfn of [{ h: 10, color: 0x4dd96b, axis: "y" }, { h: 11, color: 0xff4d4d, axis: "x" }, { h: 12, color: 0x4d8dff, axis: "z" }]) {
    const rg = new THREE.Group();
    const ring = new THREE.Mesh(new THREE.TorusGeometry(1, 0.01, 8, 72), new THREE.MeshBasicMaterial({ color: dfn.color, depthTest: false }));
    const pick = new THREE.Mesh(new THREE.TorusGeometry(1, 0.05, 6, 48), new THREE.MeshBasicMaterial({ visible: false })); // fatter invisible copy so the ring is easy to grab
    const nub = new THREE.Mesh(new THREE.SphereGeometry(1, 12, 8), new THREE.MeshBasicMaterial({ color: 0xffffff, depthTest: false }));
    for (const mm of [ring, pick]) { if (dfn.axis === "y") mm.rotation.x = Math.PI / 2; else if (dfn.axis === "x") mm.rotation.y = Math.PI / 2; mm.renderOrder = 1000; mm.userData.h = dfn.h; rg.add(mm); boxObj.userData.arrowMeshes.push(mm); }
    nub.renderOrder = 1000; nub.userData.h = dfn.h;
    if (dfn.axis === "y") { rg.add(nub); boxObj.userData.arrowMeshes.push(nub); }
    boxObj.userData.rings.push({ rg, ring, pick, nub, key: "", axis: dfn.axis, h: dfn.h });
    boxObj.add(rg);
  }
  overlay.add(boxObj);
}
function boxApply() { // push boxState into the drawn cube
  boxEnsureObj();
  boxObj.visible = boxState.on && eraseOn;
  boxObj.position.fromArray(boxState.c);
  boxObj.quaternion.copy(boxQuatOf(boxState));
  const s = boxState.s;
  if (boxState.shape === "sphere" && (s[0] !== s[1] || s[1] !== s[2])) s[1] = s[2] = s[0]; // a sphere is one size (the edits below already keep it so)
  const round = boxState.shape === "sphere";
  boxObj.userData.fill.visible = boxObj.userData.edges.visible = !round;
  boxObj.userData.sFill.visible = boxObj.userData.sEdges.visible = round;
  boxObj.userData.fill.scale.set(s[0], s[1], s[2]);
  boxObj.userData.edges.scale.set(s[0], s[1], s[2]);
  boxObj.userData.sFill.scale.set(s[0], s[1], s[2]);
  boxObj.userData.sEdges.scale.set(s[0], s[1], s[2]);
  const hs = boxObj.userData.handles;
  for (let i = 0; i < 6; i++) hs[i].position.set((BOX_AXES[i][0] * s[0]) / 2, (BOX_AXES[i][1] * s[1]) / 2, (BOX_AXES[i][2] * s[2]) / 2);
  hs[6].position.set(0, 0, 0);
  boxObj.userData.rings[0].rg.position.set(0, -s[1] / 2, 0); // the green turn ring lies around the cube's base; the red and blue tilt rings go round its middle
  boxObj.userData.rings[1].rg.position.set(0, 0, 0); boxObj.userData.rings[2].rg.position.set(0, 0, 0);
  boxObj.userData.arrows.forEach((g, ax) => g.position.set(ax === 0 ? s[0] / 2 : 0, ax === 1 ? s[1] / 2 : 0, ax === 2 ? s[2] / 2 : 0));
}
function boxTick() { // handles keep the same size on screen, near or far
  if (!boxObj || !boxObj.visible) return;
  const on = tool === "box";
  for (const h of boxObj.userData.handles) {
    h.visible = on && (h.userData.h === 6 ? boxMode === "move" : boxMode === "size"); // size: yellow dots on the faces; move: white middle dot and the arrows
    h.scale.setScalar(Math.max(0.01, camera.position.distanceTo(h.getWorldPosition(_bv)) * (h.userData.h === 6 ? 0.018 : 0.013)));
  }
  for (const R of boxObj.userData.rings) {
    R.rg.visible = on && boxMode === "rotate" && boxState.shape !== "sphere"; // Rotate mode (R) shows the rings; a ball has nothing to turn
    if (!R.rg.visible) continue;
    const d = camera.position.distanceTo(R.rg.getWorldPosition(_bv)), s = boxState.s;
    const pr = R.axis === "y" ? Math.hypot(s[0], s[2]) : R.axis === "x" ? Math.hypot(s[1], s[2]) : Math.hypot(s[0], s[1]);
    const r = Math.round(((pr / 2) * 1.12 + 0.12 + (R.axis === "y" ? 0 : 0.06)) * 50) / 50;
    const tube = Math.max(0.004, Math.pow(1.15, Math.round(Math.log(d * 0.0045) / Math.log(1.15))));
    const key = r + "|" + tube.toFixed(4);
    if (key !== R.key) {
      R.key = key;
      R.ring.geometry.dispose(); R.pick.geometry.dispose();
      R.ring.geometry = new THREE.TorusGeometry(r, tube, 8, 72);
      R.pick.geometry = new THREE.TorusGeometry(r, Math.max(tube * 4, 0.03), 6, 48);
      R.nub.scale.setScalar(tube * 3.2);
      R.nub.position.set(r, 0, 0);
    }
  }
  for (const g of boxObj.userData.arrows) {
    g.visible = on && boxMode === "move";
    g.scale.setScalar(Math.max(0.02, camera.position.distanceTo(g.getWorldPosition(_bv)) * 0.1));
  }
}
function boxInputs() { // sync the size boxes in the panel
  if (!$("boxW")) return;
  $("boxW").value = boxState.s[0].toFixed(2); $("boxH").value = boxState.s[1].toFixed(2); $("boxD").value = boxState.s[2].toFixed(2);
  $("boxX").value = boxState.c[0].toFixed(2); $("boxY").value = boxState.c[1].toFixed(2); $("boxZ").value = boxState.c[2].toFixed(2);
  $("boxYaw").value = Math.round(boxState.yaw); $("boxYawV").textContent = Math.round(boxState.yaw) + "°";
  $("boxPitch").value = Math.round(boxState.pitch || 0); $("boxPitchV").textContent = Math.round(boxState.pitch || 0) + "°";
  $("boxRoll").value = Math.round(boxState.roll || 0); $("boxRollV").textContent = Math.round(boxState.roll || 0) + "°";
}
function viewYaw() { // the turn that makes the cube face the camera
  const d = camera.getWorldDirection(new THREE.Vector3());
  return Math.round((Math.atan2(-d.x, -d.z) * 180) / Math.PI);
}
function boxCreate() { // a 1 m cube a few metres in front of the camera, facing it
  eraseRay.setFromCamera(new THREE.Vector2(0, 0), camera);
  const hit = eraseRay.intersectObject(mesh, false)[0];
  const p = eraseRay.ray.at(hit ? clamp(hit.distance, 1, 6) : 3, new THREE.Vector3());
  boxState.on = true;
  boxState.c = p.toArray().map((v) => +v.toFixed(3));
  boxState.s = [1, 1, 1];
  boxState.yaw = viewYaw(); // squared up to where you are looking, so it looks straight on
  boxState.pitch = boxState.roll = 0;
  boxApply(); boxInputs(); drawBox();
}
const HELP = {
  brush: "Paint over splats with the left mouse button to select them (yellow). Right-drag to look around, W A S D to move. Nothing is removed until you press Delete.",
  box: "Everything inside the cube turns yellow. Press Delete to remove it. Click the scene to put the cube there.",
  sphere: "Everything inside the sphere turns yellow. Press Delete to remove it. Click the scene to put the sphere there.",
};
function setBoxMode(m) {
  if (m === "rotate" && boxState.shape === "sphere") m = "move"; // a ball has nothing to turn
  boxMode = m;
  for (const b of document.querySelectorAll("#boxMode button")) b.classList.toggle("on", b.dataset.m === m);
  // the instructions live in tooltips (hover Move, Resize, or the (i) next to them)
  const sph = boxState.shape === "sphere", what = sph ? "sphere" : "cube";
  const moveTip = "Drag an arrow to move the " + what + " along that direction (red = X, green = up, blue = Z), or the white dot to move it any way. Shift with the white dot = up and down only." + (sph ? "" : " Press R (or Rotate) to turn it.");
  const rotTip = "Drag the green ring to turn the cube, the red ring to tilt it forward or back, the blue ring to lean it sideways (Shift = steps of 15°). Press R again to go back to moving.";
  const sizeTip = "Drag a yellow dot to " + (sph ? "make the sphere bigger or smaller" : "stretch that face of the cube") + "." + (sph ? " The side you grab follows the pointer." : " The opposite face stays put.");
  const mb = document.querySelectorAll("#boxMode button"); mb[0].title = moveTip + " (1)"; mb[1].title = sizeTip + " (2)"; mb[2].title = rotTip; mb[2].hidden = sph;
  $("boxInfo").title = m === "move" ? moveTip : m === "rotate" ? rotTip : sizeTip;
  boxApply();
}
function setTool(t) {
  const shape = t === "box" || t === "sphere" ? t : null; // the cube and the sphere share one gizmo
  const cur = shape || t;
  const changed = !!shape && boxState.shape !== shape;
  if (shape) boxState.shape = shape;
  if (changed && shape === "sphere") { const a = (boxState.s[0] + boxState.s[1] + boxState.s[2]) / 3; boxState.s = [a, a, a].map((v) => +v.toFixed(3)); } // cube -> sphere: one size, the average
  tool = shape ? "box" : t;
  if (tool === "pen" && boxState.on) { boxState.on = false; drawBox(); } // the pen has its own shape
  document.body.classList.toggle("boxtool", tool === "box");
  for (const b of document.querySelectorAll("#eraseTool button")) b.classList.toggle("on", b.dataset.t === cur);
  $("secBrush").hidden = tool !== "brush";
  $("secBox").hidden = tool !== "box";
  $("secPen").hidden = tool !== "pen";
  const round = boxState.shape === "sphere";
  const lab = $("secBox").querySelector(".eLab"); if (lab) lab.textContent = round ? "Sphere" : "Box";
  const wl = $("boxW").closest("label"); if (wl) wl.firstChild.textContent = round ? "Size " : "W ";
  for (const id of ["boxH", "boxD"]) { const l = $(id).closest("label"); if (l) l.hidden = round; }
  const yl = $("boxYaw").closest("label"); if (yl) yl.hidden = round;
  $("boxFace").hidden = round;
  $("eraseHelp").textContent = tool === "pen" ? PEN_HELP : merging ? MERGE_HELP : HELP[cur];
  if (tool === "box") setBoxMode(boxMode);
  if (tool === "box" && !boxState.on) boxCreate();
  else { boxApply(); boxInputs(); if (changed && boxState.on) drawBox(); }
  if (tool !== "brush") $("brushCur").classList.remove("show");
}
let editBeforeErase = false;
const MERGE_HELP = "Place the box (or sphere) over the section you want to merge, then press Copy box for merge and paste it to Claude.";
function pressEdit() { // Edit closes Erase / Merge and goes back to editing
  if (eraseOn) { editBeforeErase = false; setErase(false); setEditing(true); } else setEditing(!editing);
}
function setErase(on, kind) {
  const wasOn = eraseOn, wasMerging = merging;
  eraseOn = on;
  merging = on && kind === "merge";
  document.body.classList.toggle("erasing", on);
  document.body.classList.toggle("merging", merging);
  $("eraseBtn").classList.toggle("on", on && !merging);
  $("mergeBtn").classList.toggle("on", merging);
  if (on && wasOn && wasMerging !== merging) { selList.length = 0; drawSel(); boxState.on = false; drawBox(); setTool(merging ? "box" : "brush"); } // switching tools: start clean
  $("erasePanel").hidden = !on;
  if (on && editing) { editBeforeErase = true; setEditing(false); }
  if (!on && wasOn && editBeforeErase) { editBeforeErase = false; if (!preview) setEditing(true); } // back to editing, so Erase and Auto-pace stay put
  if (on) { $("eraseMsg").textContent = ""; $("eraseHelp").textContent = HELP[tool === "box" ? boxState.shape : tool]; }
  $("erasePanel").querySelector(".eHead b").textContent = merging ? "Merge section" : "Select and delete";
  if (merging) { if (tool !== "box" && tool !== "pen") setTool("box"); $("eraseHelp").textContent = tool === "pen" ? PEN_HELP : MERGE_HELP; }
  boxApply();
  if (!on) {
    if (selList.length) { selList.length = 0; drawSel(); hudFlash("Selection cleared (nothing was deleted)"); }
    eraseRings = eraseDots = false; applyView();
    boxState.on = false; drawBox(); setTool("brush"); penClear();
    $("brushCur").classList.remove("show");
  }
}
if (AUTHOR) {
  $("eraseBtn").hidden = false; $("mergeBtn").hidden = false;
  $("eraseBtn").addEventListener("click", () => setErase(merging ? true : !eraseOn, "erase"));
  $("mergeBtn").addEventListener("click", () => setErase(eraseOn && merging ? false : true, "merge"));
  const loadList = (arr) => { eraseList.length = 0; for (const e of arr) eraseList.push(e.t === "box" || e.t === "sphere" ? { t: e.t, c: e.c.slice(), s: e.s.slice(), yaw: e.yaw || 0, ...(e.pitch || e.roll ? { pitch: e.pitch || 0, roll: e.roll || 0 } : {}) } : { p: e.p.slice(), r: e.r }); };
  // earlier saves: the server keeps a copy of erase.json before each save; picking one loads it as a draft you can Save or Discard
  loadBackups = async function () {
    const sel = $("eraseBackups");
    try {
      const list = await fetch("/__erase-backups?splat=" + encodeURIComponent(splatName()), { cache: "no-store" }).then((r) => (r.ok ? r.json() : []));
      sel.length = 1; sel.options[0].textContent = list.length ? "Earlier saves..." : "No earlier saves yet";
      for (const b of list) { const o = document.createElement("option"); o.value = b.name; const df = b.count - eraseList.length; o.dataset.t = b.time; o.dataset.n = b.count;
        o.dataset.l = b.label || ""; o.textContent = (b.label ? "\u201c" + b.label + "\u201d \u00b7 " : "") + new Date(b.time).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", second: "2-digit" }) + " · " + b.count + " area" + (b.count === 1 ? "" : "s") + (df ? " (" + Math.abs(df) + (df > 0 ? " more" : " fewer") + " than now)" : " (same count as now)"); sel.add(o); }
      sel.disabled = !list.length;
    } catch { sel.disabled = true; }
  }
  $("eraseBackups").addEventListener("change", async (e) => {
    const name = e.target.value, opt = e.target.selectedOptions[0], when = opt && opt.dataset.t ? new Date(+opt.dataset.t).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" }) : "";
    e.target.selectedIndex = 0; if (!name) return;
    try {
      const d = await fetch("/erase-backups/" + encodeURIComponent(name), { cache: "no-store" }).then((r) => r.json());
      pushUndo(); loadList(d.spheres || []); drawErase(); draftChanged();
      const msg = "Went back to " + (opt && opt.dataset.l ? "\u201c" + opt.dataset.l + "\u201d" : "the save from " + when) + " (" + eraseList.length + " deleted area" + (eraseList.length === 1 ? "" : "s") + "). Ctrl+Z goes back.";
      hudFlash(msg); $("eraseMsg").textContent = msg + " Saving...";
    } catch { $("eraseMsg").textContent = "Couldn't load that save."; }
  });
  // name the current version: it is kept for good (never pruned) and shows up in Earlier saves by that name
  const nameRow = $("eraseNameRow"), nameIn = $("eraseNameIn");
  $("eraseName").addEventListener("click", () => { nameRow.hidden = !nameRow.hidden; if (!nameRow.hidden) { nameIn.value = ""; nameIn.focus(); } });
  async function nameVersion() {
    const name = nameIn.value.trim(); if (!name) return nameIn.focus();
    if (eraseDirty()) { clearTimeout(eraseTimer); await saveErase(); }
    try {
      const r = await fetch("/__erase-name", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name, splat: splatName() }) });
      if (!r.ok) throw new Error(r.status);
      nameRow.hidden = true; hudFlash("Named this version \u201c" + name + "\u201d"); $("eraseMsg").textContent = "Named this version \u201c" + name + "\u201d. Find it under Earlier saves."; loadBackups();
    } catch { $("eraseMsg").textContent = "Couldn't name it. Close and re-run start-author.bat, then try again."; }
  }
  $("eraseNameGo").addEventListener("click", nameVersion);
  nameIn.addEventListener("keydown", (e) => { e.stopPropagation(); if (e.key === "Enter") nameVersion(); if (e.key === "Escape") nameRow.hidden = true; });
  loadBackups(); draftChanged();
  $("eraseDone").addEventListener("click", () => setErase(false));
  $("eraseSave").addEventListener("click", () => { clearTimeout(eraseTimer); saveErase(); });
  $("eraseDelete").addEventListener("click", deleteSelection);
  $("eraseNone").addEventListener("click", selectNone);
  $("eraseClear").addEventListener("click", () => { if (!eraseList.length) return; pushUndo(); eraseList.length = 0; drawErase(); $("eraseMsg").textContent = "Deleted spots restored. Saving..."; });
  $("viewRings").addEventListener("click", () => { eraseRings = !eraseRings; applyView(); });
  $("viewDots").addEventListener("click", () => { eraseDots = !eraseDots; applyView(); });
  $("ringSz").addEventListener("input", (e) => { ringSize = Number(e.target.value); $("ringSzV").textContent = ringSize.toFixed(1) + "×"; applyView(); });
  for (const b of document.querySelectorAll("#eraseMode button")) b.addEventListener("click", () => setSelMode(b.dataset.m === "rem"));
  for (const b of document.querySelectorAll("#eraseTool button")) b.addEventListener("click", () => setTool(b.dataset.t));
  // Merge: size and place the box over the section you want, then copy exactly where it is (world + splat-file coordinates) and how many points are inside
  async function penCopy() {
    const sel = prismTester({ pts: penState.pts, n: penState.n, front: penState.front, back: penState.back }), gone = eraseList.map(shapeTester), P = splatWorldPositions(), N = P.length / 3;
    const inb = (b, x, y, z) => x >= b[0] && x <= b[3] && y >= b[1] && y <= b[4] && z >= b[2] && z <= b[5];
    let n = 0;
    for (let i = 0; i < N; i++) {
      const x = P[i * 3], y = P[i * 3 + 1], z = P[i * 3 + 2];
      if (!inb(sel.box, x, y, z) || !sel.test(x, y, z)) continue;
      let dead = false;
      for (const g of gone) if (inb(g.box, x, y, z) && g.test(x, y, z)) { dead = true; break; }
      if (!dead) n++;
    }
    const r4 = (v) => +v.toFixed(4), pn = penState.n, W = penState.pts.map((p) => p.map(r4));
    const out = {
      what: "Merge section: the splats inside this traced outline, extruded along its normal (points deleted with the Cleanup tool are excluded)",
      shape: "outline",
      points_inside: n,
      world: { polygon: W, normal: pn.map(r4), front_m: penState.front, back_m: penState.back, note: "world: x right, y up, z toward the viewer. polygon = the traced corners in order, lying on one plane. A point is inside when its offset along the normal is between -back_m and +front_m and its projection on the plane falls inside the polygon. normal points toward the side you traced from (front)." },
      splat_file: { polygon: W.map((p) => [p[0], r4(-p[2]), p[1]]), normal: [r4(pn[0]), r4(-pn[2]), r4(pn[1])], front_m: penState.front, back_m: penState.back, note: "the same prism in the splat file's own axes (x, y = -world z, z = up = world y)." },
      splat: SPLAT_URL
    };
    const txt = JSON.stringify(out, null, 2);
    let ok = false;
    try { await navigator.clipboard.writeText(txt); ok = true; } catch (e) {
      const ta = document.createElement("textarea"); ta.value = txt; ta.style.cssText = "position:fixed;opacity:0"; document.body.appendChild(ta); ta.select();
      try { ok = document.execCommand("copy"); } catch (e2) {} ta.remove();
    }
    $("eraseMsg").textContent = ok ? "Copied the outline for merge (" + n.toLocaleString() + " points). Paste it to Claude." : "Couldn't copy.";
    hudFlash(ok ? "Copied for merge" : "Couldn't copy");
  }
  $("mergeCopy").addEventListener("click", async () => {
    if (penReady()) return penCopy();
    if (!boxState.on) return hudFlash("Place the box over the section first");
    const sh = boxState.shape === "sphere" ? "sphere" : "box", c = boxState.c, s = boxState.s, yaw = boxState.yaw, pitch = boxState.pitch || 0, roll = boxState.roll || 0;
    const sel = shapeTester({ t: sh, c, s, yaw, pitch, roll }), gone = eraseList.map(shapeTester), P = splatWorldPositions(), N = P.length / 3;
    let n = 0;
    const inb = (b, x, y, z) => x >= b[0] && x <= b[3] && y >= b[1] && y <= b[4] && z >= b[2] && z <= b[5];
    for (let i = 0; i < N; i++) {
      const x = P[i * 3], y = P[i * 3 + 1], z = P[i * 3 + 2];
      if (!inb(sel.box, x, y, z) || !sel.test(x, y, z)) continue;
      let dead = false;
      for (const g of gone) if (inb(g.box, x, y, z) && g.test(x, y, z)) { dead = true; break; }
      if (!dead) n++;
    }
    mesh.updateMatrixWorld(true);
    const bq = boxQuatOf({ yaw, pitch, roll }), bAxes = [[1, 0, 0], [0, 1, 0], [0, 0, 1]].map((a) => new THREE.Vector3(...a).applyQuaternion(bq).toArray());
    const lc = mesh.worldToLocal(new THREE.Vector3().fromArray(c));
    const r4 = (v) => +v.toFixed(4);
    const out = {
      what: "Merge section: the splats inside this " + sh + " (points deleted with the Cleanup tool are excluded)",
      shape: sh,
      points_inside: n,
      world: { center: c.map(r4), size: s.map(r4), yaw_degrees_about_up: yaw, pitch_degrees: pitch, roll_degrees: roll, box_axes: bAxes.map((v) => v.map(r4)), note: "world: x right, y up, z toward the viewer. size = [width, height, depth] in metres along the box's own axes. box_axes = those three axes as unit vectors [x, up, z]. The turn is yaw about up, then pitch, then roll (three.js Euler order YXZ)." },
      splat_file: { center: [r4(c[0]), r4(-c[2]), r4(c[1])], size: s.map(r4), box_axes: bAxes.map((v) => [r4(v[0]), r4(-v[2]), r4(v[1])]), note: "the same box in the splat file's own axes (x, y = -world z, z = up = world y; matches the 'splat' line of the coordinates readout). size is still [width, height, depth] along box_axes [x, up, z]; a point is inside when its offset from the centre, projected on each axis, is within half that size." },
      mesh_local_center: lc.toArray().map(r4),
      splat: SPLAT_URL
    };
    const txt = JSON.stringify(out, null, 2);
    let ok = false;
    try { await navigator.clipboard.writeText(txt); ok = true; } catch (e) {
      const ta = document.createElement("textarea"); ta.value = txt; ta.style.cssText = "position:fixed;opacity:0"; document.body.appendChild(ta); ta.select();
      try { ok = document.execCommand("copy"); } catch (e2) {} ta.remove();
    }
    $("eraseMsg").textContent = ok ? "Copied the " + sh + " for merge (" + n.toLocaleString() + " points). Paste it to Claude." : "Couldn't copy.";
    hudFlash(ok ? "Copied for merge" : "Couldn't copy");
  });
  const boxEdited = () => { boxApply(); drawBox(); };
  for (const [id, i] of [["boxW", 0], ["boxH", 1], ["boxD", 2]]) $(id).addEventListener("input", (e) => { const v = Number(e.target.value); if (v >= 0.05 && v <= 60) { pushUndoSoon(); if (boxState.shape === "sphere") boxState.s = [v, v, v]; else boxState.s[i] = v; boxEdited(); } });
  $("boxYaw").addEventListener("input", (e) => { pushUndoSoon(); boxState.yaw = Number(e.target.value); $("boxYawV").textContent = boxState.yaw + "°"; boxEdited(); });
  $("boxNew").addEventListener("click", () => { pushUndo(); boxCreate(); });
  $("boxPitch").addEventListener("input", (e) => { pushUndoSoon(); boxState.pitch = Number(e.target.value); $("boxPitchV").textContent = boxState.pitch + "°"; boxEdited(); });
  $("boxRoll").addEventListener("input", (e) => { pushUndoSoon(); boxState.roll = Number(e.target.value); $("boxRollV").textContent = boxState.roll + "°"; boxEdited(); });
  $("boxFace").addEventListener("click", () => { pushUndo(); boxState.yaw = viewYaw(); boxState.pitch = boxState.roll = 0; boxApply(); boxInputs(); drawBox(); });
  // hold down on a letter (or on the box itself) and drag sideways to change the number, like in Figma. Shift = fine, Alt = coarse. A plain click still types.
  for (const id of ["boxX", "boxY", "boxZ", "boxW", "boxH", "boxD"]) {
    const inp = $(id), lab = inp.closest("label");
    lab.classList.add("scrub");
    let st = null;
    lab.addEventListener("pointerdown", (e) => { if (e.button === 0) st = { x: e.clientX, v: Number(inp.value), moved: false, id: e.pointerId }; });
    lab.addEventListener("pointermove", (e) => {
      if (!st) return;
      const dx = e.clientX - st.x;
      if (!st.moved) {
        if (Math.abs(dx) < 4) return;
        st.moved = true;
        try { lab.setPointerCapture(st.id); } catch {}
        inp.blur();
        document.body.classList.add("scrubbing");
        pushUndo(); undoSoonAt = performance.now();
      }
      let v = st.v + dx * 0.01 * (e.shiftKey ? 0.1 : 1) * (e.altKey ? 10 : 1);
      if (/^box[WHD]$/.test(id)) v = Math.min(60, Math.max(0.05, v));
      inp.value = v.toFixed(2);
      inp.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const end = () => { st = null; document.body.classList.remove("scrubbing"); };
    lab.addEventListener("pointerup", end);
    lab.addEventListener("pointercancel", end);
  }
  for (const b of document.querySelectorAll("#boxMode button")) b.addEventListener("click", () => setBoxMode(b.dataset.m));
  for (const [id, i] of [["boxX", 0], ["boxY", 1], ["boxZ", 2]]) $(id).addEventListener("input", (e) => { const v = Number(e.target.value); if (e.target.value !== "" && Number.isFinite(v)) { pushUndoSoon(); boxState.c[i] = v; boxEdited(); } });
  // the cube fields take numbers only: no letters, no "e", no pasted text
  for (const id of ["boxX", "boxY", "boxZ", "boxW", "boxH", "boxD"]) {
    const inp = $(id);
    inp.addEventListener("keydown", (e) => { if (!e.ctrlKey && !e.metaKey && !e.altKey && e.key.length === 1 && !/[0-9.\-]/.test(e.key)) e.preventDefault(); });
    inp.addEventListener("beforeinput", (e) => { if (e.data && /[^0-9.\-]/.test(e.data)) e.preventDefault(); });
    inp.addEventListener("paste", (e) => { const t = (e.clipboardData || window.clipboardData).getData("text"); if (!/^\s*-?\d*\.?\d+\s*$/.test(t)) e.preventDefault(); });
  }
  let undoSoonAt = 0; // typing in a size box makes many events: one undo step per burst
  function pushUndoSoon() { const now = performance.now(); if (now - undoSoonAt > 1200) pushUndo(); undoSoonAt = now; }
  const sizeEl = $("eraseR");
  // brush size is in screen pixels, so the circle never changes size on screen; the splat-space size is worked out from how far the surface is
  const setSize = (r) => { r = Math.round(Math.min(Number(sizeEl.max), Math.max(Number(sizeEl.min), r))); sizeEl.value = r; $("eraseRv").textContent = r + " px"; placeBrushCur(); };
  const worldR = (px, d) => Math.min(2, Math.max(0.01, (px * 2 * Math.max(0.05, d) * Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2)) / innerHeight));
  sizeEl.addEventListener("input", () => setSize(Number(sizeEl.value)));

  // the circle follows the pointer and shows how big the selection will be on the surface
  const cur = $("brushCur");
  let curX = -100, curY = -100, lastD = 3, stroke = null, hoverAt = 0, mod = false;
  function placeBrushCur() {
    const px = Number(sizeEl.value);
    cur.style.width = cur.style.height = px * 2 + "px";
    cur.style.left = curX + "px";
    cur.style.top = curY + "px";
  }
  let lastE = null;
  const isRemove = (e) => selRemoveMode !== !!(e.ctrlKey || e.metaKey); // Select / Deselect buttons; Ctrl flips it while held
  function showMod(e) { lastE = e; const m = isRemove(e); if (m !== mod) { mod = m; cur.classList.toggle("rem", m); } }
  window.setSelMode = (rem) => {
    selRemoveMode = rem;
    for (const b of document.querySelectorAll("#eraseMode button")) b.classList.toggle("on", (b.dataset.m === "rem") === rem);
    if (lastE) showMod(lastE); else { mod = rem; cur.classList.toggle("rem", rem); }
  };
  function rayAt(x, y) {
    eraseRay.setFromCamera(new THREE.Vector2((x / innerWidth) * 2 - 1, -(y / innerHeight) * 2 + 1), camera);
    return eraseRay;
  }
  let redrawQueued = false;
  function queueRedraw() { if (redrawQueued) return; redrawQueued = true; requestAnimationFrame(() => { redrawQueued = false; drawSel(); }); }
  function selectAt(p, r, remove) {
    if (remove) {
      let n = 0;
      for (let i = selList.length - 1; i >= 0; i--) { const b = selList[i]; if (Math.hypot(b.p[0] - p[0], b.p[1] - p[1], b.p[2] - p[2]) < r + b.r * 0.5) { selList.splice(i, 1); n++; } }
      if (n) queueRedraw();
      return n;
    }
    eraseEnsureEdit();
    const ball = { p, r };
    selList.push(ball);
    selEdit.add(ballSdf(ball, SEL_COLOR, 1));
    updateCount();
    return 1;
  }
  function brushStamp(p, r) {
    const last = stroke.last;
    if (last && Math.hypot(p[0] - last[0], p[1] - last[1], p[2] - last[2]) < r * 0.8) return;
    stroke.last = p;
    stroke.n += selectAt(p, r, stroke.remove);
  }
  function brushTo(x, y) {
    const px = Number(sizeEl.value);
    const gap = Math.max(4, px * 0.6);
    const dx = x - stroke.x, dy = y - stroke.y, dist = Math.hypot(dx, dy);
    if (dist < gap && stroke.started) return;
    // in-between points reuse the last depth (a ray test per point would be too slow); the last point is tested for real
    const steps = Math.min(12, Math.floor(dist / gap));
    for (let i = 1; i <= steps && stroke.started; i++) {
      const ray = rayAt(stroke.x + (dx * i) / (steps + 1), stroke.y + (dy * i) / (steps + 1)).ray;
      brushStamp(ray.at(lastD, new THREE.Vector3()).toArray().map((v) => +v.toFixed(3)), worldR(px, lastD));
    }
    const hit = rayAt(x, y).intersectObject(mesh, false)[0];
    stroke.x = x; stroke.y = y;
    if (!hit) return;
    stroke.started = true;
    lastD = hit.distance;
    brushStamp(hit.point.toArray().map((v) => +v.toFixed(3)), worldR(px, lastD));
  }
  window.addEventListener("pointerdown", (e) => {
    if (!eraseOn || preview || tool !== "brush" || e.target !== canvas || e.button !== 0) return;
    e.stopImmediatePropagation(); // the camera must not turn while you paint
    e.preventDefault();
    try { canvas.setPointerCapture(e.pointerId); } catch {}
    pushUndo();
    stroke = { x: e.clientX, y: e.clientY, last: null, n: 0, started: false, remove: isRemove(e) };
    $("eraseMsg").textContent = "";
    brushTo(e.clientX, e.clientY);
  }, true);
  window.addEventListener("pointermove", (e) => {
    if (!eraseOn || preview) return;
    if (tool !== "brush") { cur.classList.remove("show"); return; }
    showMod(e);
    const over = e.target === canvas || !!stroke;
    cur.classList.toggle("show", over);
    curX = e.clientX; curY = e.clientY;
    placeBrushCur();
    if (stroke) {
      for (const ev of e.getCoalescedEvents ? e.getCoalescedEvents() : [e]) brushTo(ev.clientX, ev.clientY);
    }
  });
  window.addEventListener("keydown", (e) => { if (eraseOn) showMod(e); });
  window.addEventListener("keyup", (e) => { if (eraseOn) showMod(e); });
  const endStroke = () => {
    if (!stroke) return;
    const n = stroke.n, rem = stroke.remove;
    stroke = null;
    if (!n) { eUndo.pop(); return; }
    $("eraseMsg").textContent = (rem ? "Removed from the selection. " : "") + selList.length + " spot" + (selList.length === 1 ? "" : "s") + " selected. Press Delete to remove the selected splats.";
  };
  window.addEventListener("pointerup", endStroke);
  window.addEventListener("pointercancel", endStroke);
  // box: drag the handles (white = move, yellow = resize that face), or click the scene to put the cube there
  let boxDrag = null, bdown = null;
  const _p = new THREE.Vector3(), _w = new THREE.Vector3();
  // where along the line through c0 in direction u the pointer ray comes closest (null if the line points at the camera)
  function axisT(ray, c0, u) {
    _w.fromArray(c0).sub(ray.origin);
    const b = u.dot(ray.direction), dd = u.dot(_w), ee = ray.direction.dot(_w), den = 1 - b * b;
    return Math.abs(den) < 1e-4 ? null : (b * ee - dd) / den;
  }
  // the pointer's angle around the cube's centre in the horizontal plane (0 when pointing along the cube's x axis at turn 0); null if the view is edge-on
  function ringAngle(ray, d) { // the pointer's angle round the ring's axis (right-handed about d.n, measured from d.bu towards d.bv)
    const p = ray.intersectPlane(d.plane, _p);
    if (!p) return null;
    const rx = p.x - d.c0[0], ry = p.y - d.c0[1], rz = p.z - d.c0[2];
    return Math.atan2(rx * d.bv.x + ry * d.bv.y + rz * d.bv.z, rx * d.bu.x + ry * d.bu.y + rz * d.bu.z);
  }
  // Picking works in screen pixels, so a handle is grabbed when the pointer is merely NEAR it (not exactly on a thin arrow or dot).
  const _sp = new THREE.Vector3(), _sq = new THREE.Vector3();
  function toScreen(v, out) { // world point -> pixels; null when behind the camera
    out.copy(v).project(camera);
    if (out.z > 1) return null;
    const r = canvas.getBoundingClientRect();
    out.set(r.left + (out.x * 0.5 + 0.5) * r.width, r.top + (-out.y * 0.5 + 0.5) * r.height, out.z);
    return out;
  }
  function segDist(px, py, ax, ay, bx, by) {
    const dx = bx - ax, dy = by - ay, L = dx * dx + dy * dy;
    const t = L ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / L)) : 0;
    return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
  }
  const PICK_R = { dot: 18, arrow: 14, ring: 12 }; // pixels
  function pickHandle(x, y) {
    if (!boxObj || !boxObj.visible || tool !== "box") return -1;
    boxObj.updateMatrixWorld(true);
    const U = boxObj.userData; let best = -1, bd = 1e9;
    const consider = (id, d, r, bias) => { if (d <= r && d + bias < bd) { bd = d + bias; best = id; } };
    for (const h of U.handles) { // dots: the white middle one and the yellow face ones
      if (!h.visible) continue;
      const p = toScreen(h.getWorldPosition(_sp), _sp); if (!p) continue;
      consider(h.userData.h, Math.hypot(p.x - x, p.y - y), PICK_R.dot, 0);
    }
    for (let ax = 0; ax < 3; ax++) { // arrows: the whole line from the cube out to the tip counts, with a generous width
      const g = U.arrows[ax]; if (!g.visible) continue;
      const k = g.scale.x, off = [0, 0, 0]; off[ax] = 1.36 * k;
      const a = toScreen(boxObj.localToWorld(g.position.clone()), _sp);
      const t = g.position.clone().add(new THREE.Vector3().fromArray(off));
      const c = a && toScreen(boxObj.localToWorld(t), _sq); if (!a || !c) continue;
      consider(7 + ax, segDist(x, y, a.x, a.y, c.x, c.y), PICK_R.arrow, 4); // slight bias so a dot wins when both are close
    }
    for (const R of U.rings) { // turn rings: the whole circle of each
      if (!R.rg.visible) continue;
      const r = parseFloat(R.key) || 1, o = R.rg.position; let prev = null;
      for (let k = 0; k <= 48; k++) {
        const th = (k / 48) * Math.PI * 2, cs = Math.cos(th) * r, sn = Math.sin(th) * r;
        const lp = R.axis === "y" ? new THREE.Vector3(cs, o.y, sn) : R.axis === "x" ? new THREE.Vector3(o.x, cs, sn) : new THREE.Vector3(cs, sn, o.z);
        const p = toScreen(boxObj.localToWorld(lp), _sp);
        const cur = p ? [p.x, p.y] : null;
        if (prev && cur) consider(R.h, segDist(x, y, prev[0], prev[1], cur[0], cur[1]), PICK_R.ring, 8);
        prev = cur;
      }
    }
    return best;
  }
  window.addEventListener("pointermove", (e) => { // show a grab cursor when something can be picked
    if (!eraseOn || preview || tool !== "box" || boxDrag || e.target !== canvas) return;
    canvas.style.cursor = pickHandle(e.clientX, e.clientY) >= 0 ? "grab" : "";
  });
  window.addEventListener("pointerdown", (e) => {
    if (!eraseOn || preview || tool !== "box" || e.target !== canvas || e.button !== 0) return;
    bdown = [e.clientX, e.clientY];
    const h = pickHandle(e.clientX, e.clientY);
    if (h < 0) return;
    e.stopImmediatePropagation(); e.preventDefault(); // the camera must not turn while you drag
    try { canvas.setPointerCapture(e.pointerId); } catch {}
    pushUndo();
    bdown = null;
    boxDrag = { h, c0: boxState.c.slice(), s0: boxState.s.slice() };
    if (h >= 10) {
      // a turn ring: work in the plane through the cube's centre that the ring lies in, and track the pointer's angle round its axis
      const q0 = boxQuatOf(boxState), V = THREE.Vector3;
      const [ax, bu, bv] = h === 10 ? [new V(0, 1, 0), new V(1, 0, 0), new V(0, 0, -1)] : h === 11 ? [new V(1, 0, 0), new V(0, 1, 0), new V(0, 0, 1)] : [new V(0, 0, 1), new V(1, 0, 0), new V(0, 1, 0)]; // axis, then two in-plane directions with bu x bv = axis
      boxDrag.q0 = q0; boxDrag.ax = ax; boxDrag.n = ax.clone().applyQuaternion(q0); boxDrag.bu = bu.applyQuaternion(q0); boxDrag.bv = bv.applyQuaternion(q0);
      boxDrag.plane = new THREE.Plane().setFromNormalAndCoplanarPoint(boxDrag.n, new THREE.Vector3().fromArray(boxState.c));
      boxDrag.a0 = ringAngle(rayAt(e.clientX, e.clientY).ray, boxDrag);
      if (boxDrag.a0 == null) { boxDrag = null; return; }
    } else if (h === 6) {
      const n = camera.getWorldDirection(new THREE.Vector3());
      boxDrag.plane = new THREE.Plane().setFromNormalAndCoplanarPoint(n, new THREE.Vector3().fromArray(boxState.c));
      const p0 = rayAt(e.clientX, e.clientY).ray.intersectPlane(boxDrag.plane, new THREE.Vector3());
      boxDrag.off = p0 ? p0.sub(new THREE.Vector3().fromArray(boxState.c)) : new THREE.Vector3();
    } else {
      const a = BOX_AXES[h >= 7 ? (h - 7) * 2 : h];
      boxDrag.u = new THREE.Vector3(a[0], a[1], a[2]).applyQuaternion(boxQuatOf(boxState));
      if (h >= 7) boxDrag.t0 = axisT(rayAt(e.clientX, e.clientY).ray, boxDrag.c0, boxDrag.u) ?? 0; // an arrow slides the whole cube along its axis
      else boxDrag.tf0 = axisT(rayAt(e.clientX, e.clientY).ray, boxDrag.c0, boxDrag.u); // resize: where along the axis the pointer grabbed
    }
  }, true);
  window.addEventListener("pointermove", (e) => {
    if (!boxDrag) return;
    const ray = rayAt(e.clientX, e.clientY).ray, d = boxDrag;
    if (d.h >= 10) {
      const a = ringAngle(ray, d);
      if (a == null) return;
      // turn about the ring's own axis, then read the result back as yaw / tilt / lean
      const q = d.q0.clone().multiply(new THREE.Quaternion().setFromAxisAngle(d.ax, a - d.a0));
      const eu = new THREE.Euler().setFromQuaternion(q, "YXZ"), K = 180 / Math.PI;
      let yaw = eu.y * K, pitch = eu.x * K, roll = eu.z * K;
      if (e.shiftKey) { yaw = Math.round(yaw / 15) * 15; pitch = Math.round(pitch / 15) * 15; roll = Math.round(roll / 15) * 15; }
      boxState.yaw = Math.round(yaw * 10) / 10; boxState.pitch = Math.round(pitch * 10) / 10; boxState.roll = Math.round(roll * 10) / 10;
      boxApply(); boxInputs(); drawBox();
      return;
    }
    if (d.h === 6) {
      const p = ray.intersectPlane(d.plane, _p);
      if (!p) return;
      p.sub(d.off);
      boxState.c = e.shiftKey ? [d.c0[0], +p.y.toFixed(3), d.c0[2]] : [+p.x.toFixed(3), +p.y.toFixed(3), +p.z.toFixed(3)]; // Shift: up and down only
    } else if (d.t0 !== undefined) {
      // move mode: slide the whole cube along the face's line
      const t = axisT(ray, d.c0, d.u);
      if (t === null) return;
      const k = t - d.t0;
      boxState.c = [+(d.c0[0] + d.u.x * k).toFixed(3), +(d.c0[1] + d.u.y * k).toFixed(3), +(d.c0[2] + d.u.z * k).toFixed(3)];
    } else {
      // size mode: u already points out of the grabbed face, so the face moves by how far the pointer has slid along u since the grab.
      // The opposite face stays put, and the cube grows or shrinks by exactly that much (no jump on grab).
      const ax = d.h >> 1;
      const tf = axisT(ray, d.c0, d.u);
      if (tf === null || d.tf0 == null) return;
      const size = Math.min(60, Math.max(0.05, d.s0[ax] + (tf - d.tf0)));
      const tc = (size - d.s0[ax]) / 2; // centre slides half as far as the face
      boxState.s = d.s0.slice(); boxState.s[ax] = +size.toFixed(3);
      if (boxState.shape === "sphere") { const sz = boxState.s[ax]; boxState.s = [sz, sz, sz]; } // a sphere grows evenly, so the grabbed side stays under the pointer
      boxState.c = [+(d.c0[0] + d.u.x * tc).toFixed(3), +(d.c0[1] + d.u.y * tc).toFixed(3), +(d.c0[2] + d.u.z * tc).toFixed(3)];
    }
    boxApply(); boxInputs(); drawBox();
  });
  window.addEventListener("pointerup", (e) => {
    if (boxDrag) { boxDrag = null; return; }
    if (!eraseOn || preview || tool !== "box" || !bdown || e.target !== canvas) return;
    const moved = Math.hypot(e.clientX - bdown[0], e.clientY - bdown[1]) > 5;
    bdown = null;
    if (moved) return;
    const hit = rayAt(e.clientX, e.clientY).intersectObject(mesh, false)[0];
    if (!hit) return;
    pushUndo();
    if (!boxState.on) boxCreate();
    boxState.c = hit.point.toArray().map((v) => +v.toFixed(3));
    boxApply(); drawBox();
  });

  /* ---- Pen (Merge): trace an outline by clicking points on the scene, close it, then drag it out in front of and behind its plane ---- */
  let penObj = null, penDrag = null, penDown = null;
  const PEN_AMBER = 0xffc35c, PEN_FRONT = 0x4d8dff, PEN_BACK = 0xff4d4d;
  function penEnsure() {
    if (penObj) return;
    penObj = new THREE.Group();
    const lm = () => new THREE.LineBasicMaterial({ color: PEN_AMBER, depthTest: false, transparent: true });
    const U = penObj.userData = { dots: [], hg: new THREE.SphereGeometry(1, 12, 8) };
    U.line = new THREE.Line(new THREE.BufferGeometry(), lm()); U.edges = new THREE.LineSegments(new THREE.BufferGeometry(), lm());
    U.guide = new THREE.LineSegments(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ color: 0xffffff, depthTest: false, transparent: true, opacity: 0.5 }));
    U.fill = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial({ color: PEN_AMBER, transparent: true, opacity: 0.09, depthTest: false, depthWrite: false, side: THREE.DoubleSide }));
    U.hf = new THREE.Mesh(U.hg, new THREE.MeshBasicMaterial({ color: PEN_FRONT, depthTest: false })); U.hb = new THREE.Mesh(U.hg, new THREE.MeshBasicMaterial({ color: PEN_BACK, depthTest: false }));
    U.fill.renderOrder = 997; U.line.renderOrder = U.edges.renderOrder = U.guide.renderOrder = 998; U.hf.renderOrder = U.hb.renderOrder = 1000;
    penObj.add(U.line, U.edges, U.guide, U.fill, U.hf, U.hb);
    overlay.add(penObj);
  }
  const penV = (a) => new THREE.Vector3().fromArray(a);
  const penCentroid = () => { const c = new THREE.Vector3(); for (const p of penState.pts) c.add(penV(p)); return c.multiplyScalar(1 / Math.max(1, penState.pts.length)); };
  const setGeo = (obj, positions, index) => { obj.geometry.dispose(); const g = new THREE.BufferGeometry(); g.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3)); if (index) g.setIndex(index); obj.geometry = g; };
  penRefresh = function () {
    penEnsure();
    const U = penObj.userData, pts = penState.closed ? penState.pts : penState.drawing;
    while (U.dots.length < pts.length) { const d = new THREE.Mesh(U.hg, new THREE.MeshBasicMaterial({ color: PEN_AMBER, depthTest: false })); d.renderOrder = 1000; penObj.add(d); U.dots.push(d); }
    U.dots.forEach((d, i) => { d.visible = i < pts.length; if (i < pts.length) { d.position.fromArray(pts[i]); d.material.color.setHex(i === 0 && !penState.closed ? 0xffffff : PEN_AMBER); } });
    // the open outline while tracing
    U.line.visible = !penState.closed && pts.length > 1;
    if (U.line.visible) setGeo(U.line, pts.flat());
    U.edges.visible = U.fill.visible = U.guide.visible = U.hf.visible = U.hb.visible = penState.closed;
    if (penState.closed) {
      const n = penV(penState.n), f = penState.front, b = penState.back, seg = [], P = pts.map(penV);
      for (let i = 0; i < P.length; i++) {
        const a = P[i], c = P[(i + 1) % P.length];
        for (const k of [f, -b, 0]) seg.push(a.x + n.x * k, a.y + n.y * k, a.z + n.z * k, c.x + n.x * k, c.y + n.y * k, c.z + n.z * k);
        seg.push(a.x + n.x * f, a.y + n.y * f, a.z + n.z * f, a.x - n.x * b, a.y - n.y * b, a.z - n.z * b);
      }
      setGeo(U.edges, seg);
      // translucent caps on the front and back faces
      const [e1, e2] = prismBasis(n), o = P[0], c2 = P.map((p) => new THREE.Vector2(p.clone().sub(o).dot(e1), p.clone().sub(o).dot(e2)));
      let tri = []; try { tri = THREE.ShapeUtils.triangulateShape(c2, []); } catch (e) {}
      const pos = [], idx = []; for (const k of [f, -b]) { const base = pos.length / 3; for (const p of P) pos.push(p.x + n.x * k, p.y + n.y * k, p.z + n.z * k); for (const t of tri) idx.push(base + t[0], base + t[1], base + t[2]); }
      setGeo(U.fill, pos, idx);
      const cen = penCentroid();
      U.hf.position.copy(cen).addScaledVector(n, f); U.hb.position.copy(cen).addScaledVector(n, -b);
      setGeo(U.guide, [U.hb.position.x, U.hb.position.y, U.hb.position.z, U.hf.position.x, U.hf.position.y, U.hf.position.z]);
    }
    updateCount();
  };
  penTick = function () { // dots keep one size on screen; the shape only shows in Merge with the Pen
    if (!penObj) return;
    penObj.visible = eraseOn && merging && tool === "pen";
    if (!penObj.visible) return;
    const U = penObj.userData;
    for (const d of [...U.dots, U.hf, U.hb]) if (d.visible) d.scale.setScalar(Math.max(0.01, camera.position.distanceTo(d.position) * (d === U.hf || d === U.hb ? 0.016 : 0.011)));
  };
  penClear = function () { penState.drawing = []; penState.pts = []; penState.closed = false; if (penObj) penRefresh(); $("penFront").value = penState.front.toFixed(2); $("penBack").value = penState.back.toFixed(2); updateCount(); };
  penClose = function () {
    const D = penState.drawing;
    if (D.length < 3) return hudFlash("Click at least 3 points around the section first");
    const c = new THREE.Vector3(); for (const p of D) c.add(penV(p)); c.multiplyScalar(1 / D.length);
    const n = new THREE.Vector3(); // Newell's method: the plane the traced points lie closest to
    for (let i = 0; i < D.length; i++) { const a = D[i], b = D[(i + 1) % D.length]; n.x += (a[1] - b[1]) * (a[2] + b[2]); n.y += (a[2] - b[2]) * (a[0] + b[0]); n.z += (a[0] - b[0]) * (a[1] + b[1]); }
    if (n.lengthSq() < 1e-9) n.copy(camera.getWorldDirection(new THREE.Vector3())).negate();
    n.normalize();
    if (n.dot(camera.position.clone().sub(c)) < 0) n.negate(); // the front is the side you are on
    penState.pts = D.map((p) => { const v = penV(p), k = v.clone().sub(c).dot(n); return v.addScaledVector(n, -k).toArray().map((x) => +x.toFixed(4)); });
    penState.n = n.toArray().map((x) => +x.toFixed(5));
    penState.closed = true; penState.drawing = [];
    penRefresh();
    hudFlash("Outline closed. Drag the blue and red dots to extend it");
  };
  penUndoPoint = function () { if (penState.closed) return penClear(); penState.drawing.pop(); penRefresh(); };
  const penScreen = (p, out) => toScreen(penV(p), out);
  function penPick(x, y) { // -> { kind: "v", i } for a corner, { kind: "f" | "b" } for a depth dot, or null
    if (!penObj || !penObj.visible || !penState.closed) return null;
    const U = penObj.userData; let best = null, bd = 1e9;
    for (const [k, m] of [["f", U.hf], ["b", U.hb]]) { const p = toScreen(m.position.clone(), _sp); if (p) { const d = Math.hypot(p.x - x, p.y - y); if (d <= 18 && d < bd) { bd = d; best = { kind: k }; } } }
    penState.pts.forEach((q, i) => { const p = penScreen(q, _sp); if (p) { const d = Math.hypot(p.x - x, p.y - y) + 3; if (d <= 16 && d < bd) { bd = d; best = { kind: "v", i }; } } });
    return best;
  }
  const penOn = () => eraseOn && !preview && merging && tool === "pen";
  window.addEventListener("pointermove", (e) => { if (penOn() && !penDrag && !penDown && e.target === canvas) canvas.style.cursor = penPick(e.clientX, e.clientY) ? "grab" : "crosshair"; });
  window.addEventListener("pointerdown", (e) => {
    if (!penOn() || e.target !== canvas || e.button !== 0) return;
    penDown = [e.clientX, e.clientY];
    const h = penPick(e.clientX, e.clientY);
    if (!h) return;
    e.stopImmediatePropagation(); e.preventDefault(); // the camera must not turn while you drag
    try { canvas.setPointerCapture(e.pointerId); } catch {}
    penDown = null;
    const n = penV(penState.n), cen = penCentroid();
    penDrag = { h, n, cen, f0: penState.front, b0: penState.back };
    if (h.kind === "v") penDrag.plane = new THREE.Plane().setFromNormalAndCoplanarPoint(n, penV(penState.pts[h.i]));
    else { penDrag.u = h.kind === "f" ? n : n.clone().negate(); penDrag.t0 = axisT(rayAt(e.clientX, e.clientY).ray, cen.toArray(), penDrag.u) ?? 0; }
  }, true);
  window.addEventListener("pointermove", (e) => {
    if (!penDrag) return;
    const ray = rayAt(e.clientX, e.clientY).ray, d = penDrag;
    if (d.h.kind === "v") { const p = ray.intersectPlane(d.plane, _p); if (!p) return; penState.pts[d.h.i] = p.toArray().map((x) => +x.toFixed(4)); }
    else {
      const t = axisT(ray, d.cen.toArray(), d.u); if (t === null) return;
      const v = Math.min(60, Math.max(0.02, (d.h.kind === "f" ? d.f0 : d.b0) + (t - d.t0)));
      penState[d.h.kind === "f" ? "front" : "back"] = +v.toFixed(3);
      $("penFront").value = penState.front.toFixed(2); $("penBack").value = penState.back.toFixed(2);
    }
    penRefresh();
  });
  window.addEventListener("pointerup", (e) => {
    if (penDrag) { penDrag = null; return; }
    if (!penOn() || !penDown || e.target !== canvas) { penDown = null; return; }
    const moved = Math.hypot(e.clientX - penDown[0], e.clientY - penDown[1]) > 5;
    penDown = null;
    if (moved || penState.closed) return; // a drag looks around; once closed, only the dots do anything
    const D = penState.drawing;
    if (D.length >= 3) { const p0 = penScreen(D[0], _sp); if (p0 && Math.hypot(p0.x - e.clientX, p0.y - e.clientY) <= 16) return penClose(); } // clicking the first dot closes it
    const ray = rayAt(e.clientX, e.clientY), hit = ray.intersectObject(mesh, false)[0];
    if (!hit) return hudFlash("Click on the scene to drop a point");
    D.push(hit.point.toArray().map((x) => +x.toFixed(4)));
    penRefresh();
  });
  $("penFront").addEventListener("input", (e) => { const v = Number(e.target.value); if (v >= 0.02 && v <= 60) { penState.front = v; penRefresh(); } });
  $("penBack").addEventListener("input", (e) => { const v = Number(e.target.value); if (v >= 0.02 && v <= 60) { penState.back = v; penRefresh(); } });
  $("penCloseBtn").addEventListener("click", () => penClose());
  $("penClearBtn").addEventListener("click", () => penClear());
  // keys while the eraser is open (called from the main key handler)
  window.eraseKey = (e, k) => {
    if (merging && tool === "pen") { // the Pen has its own keys
      if (k === "backspace") { penUndoPoint(); return true; }
      if (k === "enter") { if (!penState.closed) penClose(); return true; }
      if (k === "escape") { penClear(); return true; }
    }
    if (merging && !e.ctrlKey && !e.metaKey && !e.altKey && !e.repeat && k === "p") { setTool("pen"); return true; }
    if (k === "delete" || k === "backspace") { deleteSelection(); return true; }
    if (k === "escape") { selectNone(); return true; }
    if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return false;
    if (k === "b") { setTool("brush"); return true; }
    if (tool === "box" && (k === "1" || k === "2")) { setBoxMode(k === "1" ? "move" : "size"); return true; }
    if (tool === "box" && k === "r" && boxState.shape !== "sphere") { setBoxMode(boxMode === "rotate" ? "move" : "rotate"); return true; } // R: show the rotate rings (off by default)
    if (k === "n") { setTool("box"); return true; }
    if (k === "x") { setSelMode(!selRemoveMode); return true; }
    if (k === "o") { eraseRings = !eraseRings; applyView(); return true; }
    if (k === "i") { eraseDots = !eraseDots; applyView(); return true; }
    if (k === "[" || k === "]") { setSize(Number(sizeEl.value) * (k === "]" ? 1.2 : 1 / 1.2) + (k === "]" ? 1 : -1)); return true; }
    return false;
  };
}
let helpHidden = false;
try { helpHidden = localStorage.getItem("china26-help-hidden") === "1"; } catch {}
let aidTick = 0;
// size and hidden state of the camera preview window are remembered in this browser
let pipPrefs = { w: 440, hidden: false, x: null, y: null };
try { Object.assign(pipPrefs, JSON.parse(localStorage.getItem("china26-pip") || "{}")); } catch {}
const pipMaxW = () => Math.max(240, Math.min(960, window.innerWidth * 0.62));
function applyPipSize() {
  const w = Math.max(240, Math.min(pipMaxW(), pipPrefs.w));
  const h = Math.round((w * 9) / 16), el = $("pip");
  el.style.width = w + "px";
  el.style.height = h + "px";
  if (pipPrefs.x != null && pipPrefs.y != null) {
    // moved by hand: pinned by its top-left corner, kept on screen
    pipPrefs.x = Math.max(0, Math.min(window.innerWidth - w, pipPrefs.x));
    pipPrefs.y = Math.max(0, Math.min(window.innerHeight - h, pipPrefs.y));
    el.style.left = pipPrefs.x + "px";
    el.style.top = pipPrefs.y + "px";
    el.style.right = el.style.bottom = "auto";
  } else {
    el.style.left = el.style.top = el.style.right = el.style.bottom = "";
  }
}
function savePip() { try { localStorage.setItem("china26-pip", JSON.stringify(pipPrefs)); } catch {} }
if (AUTHOR) {
  applyPipSize();
  $("pipHide").addEventListener("click", () => { pipPrefs.hidden = true; savePip(); });
  $("pipChip").addEventListener("click", () => { pipPrefs.hidden = false; savePip(); });
  window.addEventListener("resize", applyPipSize);
  // drag the label bar to move the preview anywhere; double-click it to send it back to the corner
  const lab = document.querySelector("#pip .pipLabel");
  lab.title = "Drag to move · double-click to put it back";
  lab.addEventListener("pointerdown", (e) => {
    if (e.target.closest("button")) return;
    e.preventDefault();
    e.stopPropagation();
    try { lab.setPointerCapture(e.pointerId); } catch {}
    const r0 = $("pip").getBoundingClientRect(), dx = e.clientX - r0.left, dy = e.clientY - r0.top;
    document.body.classList.add("pipMoving");
    const move = (ev) => { pipPrefs.x = ev.clientX - dx; pipPrefs.y = ev.clientY - dy; applyPipSize(); };
    const up = () => { lab.removeEventListener("pointermove", move); lab.removeEventListener("pointerup", up); lab.removeEventListener("pointercancel", up); document.body.classList.remove("pipMoving"); savePip(); };
    lab.addEventListener("pointermove", move);
    lab.addEventListener("pointerup", up);
    lab.addEventListener("pointercancel", up);
  });
  lab.addEventListener("dblclick", (e) => { if (e.target.closest("button")) return; pipPrefs.x = pipPrefs.y = null; applyPipSize(); savePip(); });
  const grip = document.querySelector("#pip .pipGrip");
  grip.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    e.stopPropagation();
    try { grip.setPointerCapture(e.pointerId); } catch {}
    const r0 = $("pip").getBoundingClientRect(), x0 = e.clientX, w0 = r0.width;
    const move = (ev) => {
      pipPrefs.w = Math.max(240, Math.min(pipMaxW(), w0 + (x0 - ev.clientX)));
      if (pipPrefs.x != null) { // moved by hand: the opposite (bottom-right) corner stays put while the size changes
        const w1 = Math.max(240, Math.min(pipMaxW(), pipPrefs.w));
        pipPrefs.x = r0.right - w1;
        pipPrefs.y = r0.bottom - Math.round((w1 * 9) / 16);
      }
      applyPipSize();
    };
    const up = () => { grip.removeEventListener("pointermove", move); grip.removeEventListener("pointerup", up); savePip(); };
    grip.addEventListener("pointermove", move);
    grip.addEventListener("pointerup", up);
  });
}
function updateCoords() {
  const box = $("coords");
  // coordinates (every few frames is plenty)
  if (box.hidden) box.hidden = false;
  if (++aidTick % 4 === 0) {
    const p = camera.position;
    _pipE.setFromQuaternion(camera.quaternion, "YXZ");
    const f = (v) => (v < 0 ? "" : " ") + v.toFixed(2);
    box.innerHTML = "<i>world </i>x" + f(p.x) + "  y" + f(p.y) + "  z" + f(p.z) + "\n<i>splat </i>x" + f(p.x) + "  y" + f(-p.z) + "  z" + f(p.y) +
      "\n<i>look  </i>yaw " + THREE.MathUtils.radToDeg(_pipE.y).toFixed(0) + "°  pitch " + THREE.MathUtils.radToDeg(_pipE.x).toFixed(0) + "°";
  }
}
function updateAuthorAids() {
  const pip = $("pip");
  updateCoords();
  // preview of the selected point
  const show = curve && mode === "free" && selected >= 0 && wpT[selected] != null;
  const open = show && !pipPrefs.hidden;
  if (pip.hidden === open) pip.hidden = !open;
  const chip = $("pipChip");
  const wantChip = show && pipPrefs.hidden;
  if (chip.hidden === wantChip) chip.hidden = !wantChip;
  if (!open) return;
  const r = pip.getBoundingClientRect();
  samplePathT(wpT[selected], _pipP, _pipQ);
  pipCam.position.copy(_pipP);
  pipCam.quaternion.copy(_pipQ);
  pipCam.fov = camera.fov;
  pipCam.aspect = r.width / r.height;
  pipCam.updateProjectionMatrix();
  pipCam.updateMatrixWorld(true);
  pip.querySelector(".pipTitle").textContent = "Chapter " + (selected + 1) + " · how the tour sees it";
  const full = renderer.getSize(new THREE.Vector2());
  const vx = r.left, vy = full.y - r.bottom;
  renderer.setScissorTest(true);
  renderer.setScissor(vx, vy, r.width, r.height);
  renderer.setViewport(vx, vy, r.width, r.height);
  renderer.clear();
  const au = spark.autoUpdate;
  spark.autoUpdate = false; // keep the splat ordering for the main view; do not re-sort for the little window
  renderer.render(scene, pipCam);
  spark.autoUpdate = au;
  renderer.setScissorTest(false);
  renderer.setViewport(0, 0, full.x, full.y);
}

/* ------------------------------------------------------------------ *
 *  Go
 * ------------------------------------------------------------------ */
rebuildPath();
startPose();
const defaultStart = { p: camera.position.clone(), q: camera.quaternion.clone() };
if (curve && !AUTHOR) {
  setMode("tour");
  // visitors: the tour starts by itself, but only once the reveal has finished (it waits at the first spot meanwhile)
  REVEAL.startU = tourU;
  REVEAL.holdTour = REVEAL.on;
  playing = !REVEAL.on;
  $("playBtn").textContent = playing ? "❚❚" : "▶";
} else setMode("free");
renderer.setAnimationLoop(frame);

/* Tuning panel (add ?tune to the address): sliders for the reveal and tour start, loaded only when asked for. */
if (params.has("tune") && REVEAL.on) {
  const css = document.createElement("link"); css.rel = "stylesheet"; css.href = "./vendor/dialkit/styles.css"; document.head.append(css);
  const st = document.createElement("style"); st.textContent = ".dialkit-folder-root{display:flex !important;flex-direction:column} .dialkit-folder-root>.dialkit-panel-header{display:contents} .dialkit-folder-root>.dialkit-panel-header>.dialkit-folder-header-top{order:1} .dialkit-folder-root>.dialkit-folder-content{order:2} .dialkit-folder-root>.dialkit-panel-header>.dialkit-panel-toolbar{order:3;margin-top:8px} .dialkit-folder-root>.dialkit-folder-content>.dialkit-folder-inner{display:flex;flex-direction:column} .dialkit-folder-root .dialkit-versions{order:99}"; document.head.append(st);   // Copy prompt and New version go to the bottom of the panel
  const js = document.createElement("script"); js.src = "./vendor/dialkit/browser.global.js";
  js.onload = () => {
    DialKit.createDialRoot({ position: "top-right", defaultOpen: true, theme: "dark" });
    DialKit.createDialKit("Reveal", {
      "Tour starts at (%)": [Math.round(REVEAL.tourAt * 100), 0, 100, 1],
      "Reveal duration (s)": [REVEAL.seconds, 2, 30, 0.5],
      "Replay": { type: "action" },
      "Copy settings": { type: "action" },
    }, {
      onAction: (name) => {
        if (name === "Replay") resetView();   // same as pressing R: back to the start and the reveal plays again
        else if (name === "Copy settings") navigator.clipboard?.writeText(JSON.stringify({ tourAt: REVEAL.tourAt, seconds: REVEAL.seconds }, null, 2)).catch(() => {});
      },
    }).subscribe((v) => {
      REVEAL.tourAt = v["Tour starts at (%)"] / 100;
      if (v["Reveal duration (s)"] !== REVEAL.seconds) { REVEAL.seconds = v["Reveal duration (s)"]; if (revealU) revealU.speed.value = 1 / REVEAL.seconds; }
      try { localStorage.setItem(TUNE_KEY, JSON.stringify({ tourAt: REVEAL.tourAt, seconds: REVEAL.seconds })); } catch {}
    }, false);
  };
  document.head.append(js);
}

$("loader").classList.add("done");
if (AUTHOR) {
  hudFlash(pathData.waypoints.length ? "Loaded your saved path" : "Fly to a spot, press P to drop a chapter");
}
if (!AUTHOR) {
  const pb = $("ptsBtn");
  pb.textContent = "Chapters";
  pb.title = "Jump to a place";
  pb.addEventListener("click", () => {
    $("pts").hidden = !$("pts").hidden;
    pb.classList.toggle("on", !$("pts").hidden);
  });
  renderChapters();
  // Desktop: start with the Chapters list open (phones keep it closed to save room).
  if (!matchMedia("(max-width:640px), (pointer:coarse)").matches && !pb.hidden) {
    $("pts").hidden = false;
    pb.classList.add("on");
  }
}
if (AUTHOR) {
  $("coords").hidden = false;
  // click the coordinates to copy them (world, splat and look lines as plain text)
  $("coords").title = "Click to copy";
  $("coords").addEventListener("click", async () => {
    const txt = $("coords").textContent.replace(/[ \t]+/g, " ").trim();
    let ok = false;
    try { await navigator.clipboard.writeText(txt); ok = true; } catch (e) {
      const ta = document.createElement("textarea");
      ta.value = txt; ta.style.cssText = "position:fixed;opacity:0"; document.body.appendChild(ta); ta.select();
      try { ok = document.execCommand("copy"); } catch (e2) {} ta.remove();
    }
    hudFlash(ok ? "Coordinates copied" : "Couldn't copy");
  });
  document.body.classList.add("author");
  const pb = $("ptsBtn");
  pb.hidden = false;
  const togglePts = () => {
    $("pts").hidden = !$("pts").hidden;
    pb.classList.toggle("on", !$("pts").hidden);
  };
  pb.addEventListener("click", togglePts);
  window.__togglePts = togglePts;
  $("pts").hidden = true; // the Chapters list starts closed in the editor; open it with the Chapters button
  const eb = $("editBtn");
  eb.hidden = false;
  eb.addEventListener("click", pressEdit);
  $("motionBtn").hidden = false;
  $("motionBtn").addEventListener("click", pressMotion);
}

/* ------------------------------------------------------------------ *
 *  Speed graph (author): speed against time. Dots sit on the points (drag up / down = how fast the camera is moving as it
 *  passes, double-click = back to automatic); bars sit between points (drag up / down = how fast that stretch is flown,
 *  which makes it take less or more time).
 * ------------------------------------------------------------------ */
const SP = { l: 8, r: 8, t: 26, b: 22 };
// Other graphs: how the camera's heading / tilt (Look) and height change over the tour. Dots sit on the points, drag up / down to edit them.
let gTab = "speed", gLo = 0, gHi = 1;
const R2D = 180 / Math.PI, _gp = new THREE.Vector3(), _gq = new THREE.Quaternion(), _ge = new THREE.Euler();
const GHELP = {
  speed: "dots: drag up / down = speed, sideways = move in time, double-click = type a value, F9 = easy ease (select several, hold Alt / ⌘ to spread them out) · click one to show its handles · handles: sideways = influence, up / down = speed, Alt / ⌘ = one side · drag the curve between chapters to speed up / slow down that stretch · double-click to reset · drag empty space to select several chapters (Shift = add)",
  look: "orange: heading (left / right) · blue: tilt (up / down) · drag a dot up / down to turn the view, sideways to move it in time · drag empty space to select several",
  height: "drag a dot up / down to raise or lower that chapter, sideways to move it in time · drag empty space to select several",
};
function seriesModel(tab) {
  const wps = pathData.waypoints, n = wps.length;
  if (!curve || !rotSpline || n < 2) return null;
  const N = 240, yawC = [], pitC = [], yC = [];
  let prev = null;
  for (let k = 0; k <= N; k++) {
    samplePathT(k / N, _gp, _gq);
    _ge.setFromQuaternion(_gq, "YXZ");
    let yw = _ge.y * R2D;
    if (prev !== null) { while (yw - prev > 180) yw -= 360; while (yw - prev < -180) yw += 360; }
    prev = yw;
    yawC.push(yw); pitC.push(_ge.x * R2D); yC.push(_gp.y);
  }
  const idx = (t) => Math.round(clamp(t, 0, 1) * N);
  const nodes = (fn) => wps.map((w, i) => ({ i, t: wpT[i], v: fn(w, i) }));
  if (tab === "height") return [{ key: "y", color: "#6ee7a8", unit: " m", dec: 2, curve: yC, nodes: nodes((w) => w.p[1]) }];
  const eul = (w) => _ge.setFromQuaternion(_gq.set(...w.q), "YXZ");
  return [
    { key: "yaw", color: "#f5f3f1", unit: "°", dec: 0, curve: yawC, nodes: nodes((w, i) => { const b = eul(w).y * R2D; return b + 360 * Math.round((yawC[idx(wpT[i])] - b) / 360); }) },
    { key: "pitch", color: "#7cc4ff", unit: "°", dec: 0, curve: pitC, nodes: nodes((w) => eul(w).x * R2D) },
  ];
}
function niceStep(span) {
  const raw = span / 4, p = Math.pow(10, Math.floor(Math.log10(raw))), f = raw / p;
  return (f < 1.5 ? 1 : f < 3.5 ? 2 : f < 7.5 ? 5 : 10) * p;
}
function drawSeries(c, g) {
  const ser = seriesModel(gTab);
  if (!ser) { c.fillStyle = "#d8d3ca"; c.font = "12px Geist, system-ui, sans-serif"; c.fillText("Add at least 2 chapters to see this graph", 12, g.H / 2); return; }
  if (!speedDrag) {
    let lo = Infinity, hi = -Infinity;
    ser.forEach((s) => { s.curve.forEach((v) => { lo = Math.min(lo, v); hi = Math.max(hi, v); }); s.nodes.forEach((nd) => { lo = Math.min(lo, nd.v); hi = Math.max(hi, nd.v); }); });
    const minSpan = gTab === "height" ? 0.6 : 30;
    if (hi - lo < minSpan) { const mid = (hi + lo) / 2; lo = mid - minSpan / 2; hi = mid + minSpan / 2; }
    const pad = (hi - lo) * 0.12;
    gLo = lo - pad; gHi = hi + pad;
  }
  const X = (t) => g.x0 + (g.x1 - g.x0) * t, Y = (v) => g.y0 - ((v - gLo) / (gHi - gLo)) * (g.y0 - g.y1);
  c.font = "10px ui-monospace, Consolas, monospace";
  const step = niceStep(gHi - gLo);
  for (let v = Math.ceil(gLo / step) * step; v <= gHi; v += step) {
    c.strokeStyle = "#ffffff14"; c.lineWidth = 1; c.beginPath(); c.moveTo(g.x0, Y(v) + 0.5); c.lineTo(g.x1, Y(v) + 0.5); c.stroke();
    c.fillStyle = "#ffffff70"; c.fillText(+v.toFixed(2) + ser[0].unit, g.x0 + 3, Y(v) - 3);
  }
  ser[0].nodes.forEach((nd) => { c.strokeStyle = "#ffffff12"; c.beginPath(); c.moveTo(X(nd.t) + 0.5, g.y1); c.lineTo(X(nd.t) + 0.5, g.y0); c.stroke(); });
  ser.forEach((s) => {
    c.beginPath();
    s.curve.forEach((v, k) => { const x = X(k / (s.curve.length - 1)), y = Y(v); k ? c.lineTo(x, y) : c.moveTo(x, y); });
    c.strokeStyle = s.color; c.lineWidth = 2; c.stroke();
  });
  ser.forEach((s) => s.nodes.forEach((nd) => {
    const hot = (speedHover && speedHover.kind === "snode" && speedHover.key === s.key && speedHover.i === nd.i) || (speedDrag && speedDrag.kind === "snode" && speedDrag.key === s.key && speedDrag.i === nd.i);
    c.beginPath(); c.arc(X(nd.t), Y(nd.v), hot ? 7 : 5.5, 0, 7);
    c.fillStyle = nd.i === selected ? "#b388ff" : "#141416"; c.fill();
    c.lineWidth = 2; c.strokeStyle = s.color; c.stroke();
    if (gSel.size > 1 && gSel.has(nd.i)) { c.beginPath(); c.arc(X(nd.t), Y(nd.v), 9.5, 0, 7); c.lineWidth = 1.5; c.strokeStyle = "#fff"; c.stroke(); }
    if (hot) { c.fillStyle = "#fff"; c.fillText(nd.v.toFixed(s.dec) + s.unit, Math.min(X(nd.t) + 10, g.x1 - 50), Y(nd.v) - 10); }
  }));
  const ph = X(clamp(tourTarget, 0, 1));
  c.strokeStyle = "#ff5c8a"; c.lineWidth = 1.5; c.beginPath(); c.moveTo(ph + 0.5, g.y1 - 6); c.lineTo(ph + 0.5, g.y0); c.stroke();
  drawMarquee(c);
  speedLast = tourTarget; speedDirty = false;
  const k = Math.round(clamp(tourTarget, 0, 1) * (ser[0].curve.length - 1));
  $("speedTotal").textContent = "now: " + ser.map((s) => (ser.length > 1 ? s.key + " " : "") + s.curve[k].toFixed(s.dec) + s.unit).join(" · ");
}
function seriesPick(e) {
  const ser = seriesModel(gTab);
  if (!ser) return null;
  const r = $("speedCv").getBoundingClientRect(), px = e.clientX - r.left, py = e.clientY - r.top, g = speedGeom();
  const X = (t) => g.x0 + (g.x1 - g.x0) * t, Y = (v) => g.y0 - ((v - gLo) / (gHi - gLo)) * (g.y0 - g.y1);
  let best = null, bd = 12;
  ser.forEach((s) => s.nodes.forEach((nd) => { const d = Math.hypot(X(nd.t) - px, Y(nd.v) - py); if (d < bd) { bd = d; best = { kind: "snode", key: s.key, i: nd.i }; } }));
  return best;
}
function setGraphTab(t) {
  gTab = t;
  [["speed", "gtSpeed"], ["look", "gtLook"], ["height", "gtHeight"]].forEach(([k, id]) => $(id).classList.toggle("on", k === t));
  $("speedHelp").textContent = GHELP[t];
  $("speedReset").hidden = t !== "speed";
  speedHover = null;
  closeValBox();
  speedDirty = true;
  drawSpeed();
}
function speedGeom() {
  const cv = $("speedCv");
  const W = cv.clientWidth, H = cv.clientHeight;
  return { W, H, x0: SP.l, x1: W - SP.r, y0: H - SP.b, y1: SP.t };
}
function speedModel() {
  const wps = pathData.waypoints, n = wps.length;
  if (!curve || n < 2) return null;
  const len = curve.getLength(), dur = Math.max(pathData.duration, 1);
  const at = (x) => {
    const e = 0.0025, a = Math.max(0, x - e), b = Math.min(1, x + e);
    return ((tlToU(b) - tlToU(a)) / Math.max(b - a, 1e-9)) * (len / dur);
  };
  const k = len / dur;
  // dots and handles show the speed the camera really has there (what the curve does), not the value asked for, so they never float off it
  const nodes = wpT.map((t, i) => {
    const hr = i < n - 1 ? wpT[i + 1] - wpT[i] : 0, hl = i > 0 ? wpT[i] - wpT[i - 1] : 0;
    const bo = i < n - 1 ? segB[i] : null, bi = i > 0 ? segB[i - 1] : null;
    const so = bo && bo[8] * hr > 1e-9 ? ((bo[5] - bo[4]) / (bo[8] * hr)) * k : null;
    const si = bi && bi[9] * hl > 1e-9 ? ((bi[7] - bi[6]) / (bi[9] * hl)) * k : null;
    return { i, t, v: so ?? si ?? 0, vi: si ?? so ?? 0, hr, hl, io: bo ? bo[8] : 0, ii: bi ? bi[9] : 0 };
  });
  const segs = [];
  for (let i = 0; i < n - 1; i++) {
    const L = (wpU[i + 1] - wpU[i]) * len, T = (wpT[i + 1] - wpT[i]) * dur;
    segs.push({ i, t0: wpT[i], t1: wpT[i + 1], L, T, v: L / Math.max(T, 1e-6) });
  }
  return { len, dur, at, nodes, segs };
}
function speedYScale(m) {
  let mx = 0.5;
  for (let k = 0; k <= 200; k++) mx = Math.max(mx, m.at(k / 200));
  m.nodes.forEach((n) => (mx = Math.max(mx, n.v, n.vi)));
  m.segs.forEach((s) => (mx = Math.max(mx, s.v)));
  return Math.ceil(mx * 1.2 * 2) / 2;
}
// the dots of the current graph in canvas pixels (for the selection box)
function graphNodeSpots() {
  const g = speedGeom(), X = (t) => g.x0 + (g.x1 - g.x0) * t, out = [];
  if (gTab === "speed") {
    const m = speedModel();
    if (!m) return out;
    const Y = (v) => g.y0 - (g.y0 - g.y1) * Math.min(v / speedYMax, 1.02);
    m.nodes.forEach((n) => out.push({ i: n.i, x: X(n.t), y: Y(n.v) }));
  } else {
    const ser = seriesModel(gTab);
    if (!ser) return out;
    const Y = (v) => g.y0 - ((v - gLo) / (gHi - gLo)) * (g.y0 - g.y1);
    ser.forEach((s) => s.nodes.forEach((nd) => out.push({ i: nd.i, x: X(nd.t), y: Y(nd.v) })));
  }
  return out;
}
// values of every dot as a drag starts, so a group of selected dots moves together by the same amount
function graphBase(hit) {
  const base = {};
  if (hit.kind === "node") speedModel().nodes.forEach((n) => (base[n.i] = n.v));
  else seriesModel(gTab).find((x) => x.key === hit.key).nodes.forEach((nd) => (base[nd.i] = nd.v));
  return base;
}
function drawMarquee(c) {
  const d = speedDrag;
  if (!d || d.kind !== "marquee" || !d.moved) return;
  const x = Math.min(d.x0, d.x1), y = Math.min(d.y0, d.y1), w = Math.abs(d.x1 - d.x0), h = Math.abs(d.y1 - d.y0);
  c.fillStyle = "#b388ff22"; c.fillRect(x, y, w, h);
  c.strokeStyle = "#b388ff"; c.lineWidth = 1; c.setLineDash([4, 3]); c.strokeRect(x + 0.5, y + 0.5, w, h); c.setLineDash([]);
}
function drawSpeed() {
  if (!speedOn || !$("speedPanel") || !document.body.classList.contains("motion")) return;
  const cv = $("speedCv"), m = gTab === "speed" ? speedModel() : null;
  const dpr = Math.min(window.devicePixelRatio || 1, 2), g = speedGeom();
  if (!g.W || !g.H) return;
  if (cv.width !== Math.round(g.W * dpr) || cv.height !== Math.round(g.H * dpr)) { cv.width = Math.round(g.W * dpr); cv.height = Math.round(g.H * dpr); }
  const c = cv.getContext("2d");
  c.setTransform(dpr, 0, 0, dpr, 0, 0);
  c.clearRect(0, 0, g.W, g.H);
  if (gTab !== "speed") return drawSeries(c, g);
  if (!m) { c.fillStyle = "#d8d3ca"; c.font = "12px Geist, system-ui, sans-serif"; c.fillText("Add at least 2 chapters to see speed", 12, g.H / 2); return; }
  if (!speedDrag) speedYMax = speedYScale(m);
  const X = (t) => g.x0 + (g.x1 - g.x0) * t, Y = (v) => g.y0 - (g.y0 - g.y1) * Math.min(v / speedYMax, 1.02);
  c.font = "10px ui-monospace, Consolas, monospace";
  // grid + labels
  const step = speedYMax > 4 ? 1 : 0.5;
  c.lineWidth = 1;
  for (let v = 0; v <= speedYMax + 1e-6; v += step) {
    c.strokeStyle = "#ffffff14"; c.beginPath(); c.moveTo(g.x0, Y(v) + 0.5); c.lineTo(g.x1, Y(v) + 0.5); c.stroke();
    c.fillStyle = "#ffffff70"; c.fillText(v.toFixed(v % 1 ? 1 : 0) + " m/s", g.x0 + 3, Y(v) - 3);
  }
  // chapter / point guides
  m.nodes.forEach((n) => { c.strokeStyle = "#ffffff12"; c.beginPath(); c.moveTo(X(n.t) + 0.5, g.y1); c.lineTo(X(n.t) + 0.5, g.y0); c.stroke(); });
  // the speed curve itself
  c.beginPath();
  for (let k = 0; k <= 240; k++) { const t = k / 240, x = X(t), y = Y(Math.max(m.at(t), 0)); k ? c.lineTo(x, y) : c.moveTo(x, y); }
  c.strokeStyle = "#f5f3f1"; c.lineWidth = 2; c.stroke();
  c.lineTo(X(1), g.y0); c.lineTo(X(0), g.y0); c.closePath(); c.fillStyle = "#f5f3f11f"; c.fill();
  // hovering or dragging the curve between two points: that stretch is shaded, with its average speed and time
  m.segs.forEach((s) => {
    const hot = (speedHover && speedHover.kind === "seg" && speedHover.i === s.i) || (speedDrag && speedDrag.kind === "seg" && speedDrag.i === s.i);
    if (!hot) return;
    c.beginPath();
    for (let k = 0; k <= 60; k++) { const t = s.t0 + ((s.t1 - s.t0) * k) / 60, x = X(t), y = Y(Math.max(m.at(t), 0)); k ? c.lineTo(x, y) : c.moveTo(x, y); }
    c.lineTo(X(s.t1), g.y0); c.lineTo(X(s.t0), g.y0); c.closePath(); c.fillStyle = "#ffffff26"; c.fill();
    c.fillStyle = "#fff"; c.fillText("avg " + s.v.toFixed(2) + " m/s · " + s.T.toFixed(1) + " s", Math.max(g.x0 + 4, Math.min(X((s.t0 + s.t1) / 2) - 50, g.x1 - 120)), g.y1 - 8);
  });
  // handles of the selected point (like After Effects): drag sideways = influence, up / down = speed
  const sn = m.nodes[selected];
  if (sn) {
    const hs = [];
    if (sn.i < m.nodes.length - 1) hs.push({ kind: "hout", x: sn.t + sn.io * sn.hr, v: sn.v });
    if (sn.i > 0) hs.push({ kind: "hin", x: sn.t - sn.ii * sn.hl, v: sn.vi });
    hs.forEach((h) => {
      const hot = (speedHover && speedHover.kind === h.kind) || (speedDrag && speedDrag.kind === h.kind);
      c.strokeStyle = "#b388ff"; c.lineWidth = 1.5; c.beginPath(); c.moveTo(X(sn.t), Y(sn.v)); c.lineTo(X(h.x), Y(h.v)); c.stroke();
      c.beginPath(); c.arc(X(h.x), Y(h.v), hot ? 6 : 4.5, 0, 7); c.fillStyle = "#b388ff"; c.fill(); c.lineWidth = 1.5; c.strokeStyle = "#141416"; c.stroke();
      if (hot) { c.fillStyle = "#fff"; c.fillText(h.v.toFixed(2) + " m/s · " + Math.round((h.kind === "hout" ? sn.io : sn.ii) * 100) + "%", X(h.x) + 9, Y(h.v) - 9); }
    });
  }
  // point dots (speed as the camera passes the point)
  m.nodes.forEach((n) => {
    const w = pathData.waypoints[n.i], hot = (speedHover && speedHover.kind === "node" && speedHover.i === n.i) || (speedDrag && speedDrag.kind === "node" && speedDrag.i === n.i);
    c.beginPath(); c.arc(X(n.t), Y(n.v), hot ? 7 : 5.5, 0, 7);
    c.fillStyle = w.v != null || w.io != null || w.ii != null ? "#6ee7a8" : n.i === selected ? "#b388ff" : "#141416"; c.fill();
    c.lineWidth = 2; c.strokeStyle = w.v != null ? "#141416" : "#6ee7a8"; c.stroke();
    if (gSel.size > 1 && gSel.has(n.i)) { c.beginPath(); c.arc(X(n.t), Y(n.v), 9.5, 0, 7); c.lineWidth = 1.5; c.strokeStyle = "#fff"; c.stroke(); }
    if (hot) { c.fillStyle = "#fff"; c.fillText(n.v.toFixed(2) + " m/s" + (w.v != null ? "" : " · auto"), Math.min(X(n.t) + 10, g.x1 - 80), Y(n.v) - 10); }
  });
  // playhead
  const ph = X(clamp(tourTarget, 0, 1));
  c.strokeStyle = "#ff5c8a"; c.lineWidth = 1.5; c.beginPath(); c.moveTo(ph + 0.5, g.y1 - 6); c.lineTo(ph + 0.5, g.y0); c.stroke();
  drawMarquee(c);
  speedLast = tourTarget; speedDirty = false;
  $("speedTotal").textContent = "total " + fmtT(m.dur) + " · length " + m.len.toFixed(1) + " m";
}
function speedPick(e) {
  if (gTab !== "speed") return seriesPick(e);
  const m = speedModel();
  if (!m) return null;
  const r = $("speedCv").getBoundingClientRect(), px = e.clientX - r.left, py = e.clientY - r.top, g = speedGeom();
  const X = (t) => g.x0 + (g.x1 - g.x0) * t, Y = (v) => g.y0 - (g.y0 - g.y1) * Math.min(v / speedYMax, 1.02);
  let best = null, bd = 12;
  const sn = m.nodes[selected];
  if (sn) {
    const hs = [];
    if (sn.i < m.nodes.length - 1) hs.push({ kind: "hout", i: sn.i, x: sn.t + sn.io * sn.hr, v: sn.v });
    if (sn.i > 0) hs.push({ kind: "hin", i: sn.i, x: sn.t - sn.ii * sn.hl, v: sn.vi });
    hs.forEach((h) => { const d = Math.hypot(X(h.x) - px, Y(h.v) - py); if (d < bd) { bd = d; best = { kind: h.kind, i: h.i }; } });
    if (best) return best;
  }
  bd = 12;
  m.nodes.forEach((n) => { const d = Math.hypot(X(n.t) - px, Y(n.v) - py); if (d < bd) { bd = d; best = { kind: "node", i: n.i }; } });
  if (best) return best;
  bd = 10;
  // the curve itself between two points: drag it up / down to speed up or slow down that stretch
  const xt = (px - g.x0) / (g.x1 - g.x0);
  m.segs.forEach((s) => {
    if (xt < s.t0 || xt > s.t1) return;
    const d = Math.abs(Y(Math.max(m.at(xt), 0)) - py);
    if (d < bd) { bd = d; best = { kind: "seg", i: s.i }; }
  });
  return best;
}
function seriesSetFromY(hit, e) {
  const r = $("speedCv").getBoundingClientRect(), g = speedGeom();
  const v = gLo + ((g.y0 - (e.clientY - r.top)) / (g.y0 - g.y1)) * (gHi - gLo);
  const apply = (w, val) => {
    if (hit.key === "y") w.p[1] = +val.toFixed(3);
    else {
      _ge.setFromQuaternion(_gq.set(...w.q), "YXZ");
      if (hit.key === "yaw") _ge.y = val / R2D;
      else _ge.x = clamp(val, -85, 85) / R2D;
      _ge.z = 0;
      w.q = _gq.setFromEuler(_ge).toArray().map((x) => +x.toFixed(6));
    }
  };
  if (speedDrag.group && speedDrag.group.length > 1) {
    const dv = v - speedDrag.base[hit.i];
    speedDrag.group.forEach((i) => apply(pathData.waypoints[i], speedDrag.base[i] + dv));
  } else apply(pathData.waypoints[hit.i], v);
  rebuildPath();
}
// sideways drag of dots = move those points in time. Several selected: they move together, or with Alt / Cmd they spread out / squeeze in.
function speedTimeFromX(d, e) {
  const g = speedGeom(), wps = pathData.waypoints, n = wps.length;
  const idx = (d.group && d.group.length > 1 ? d.group : [d.i]).filter((i) => i > 0 && i < n - 1).sort((a, b) => a - b);
  if (!idx.length) return hudFlash("The first and last chapters stay at the start and the end");
  const dt = (e.clientX - d.sx) / (g.x1 - g.x0);
  const c = d.tBase[idx[0]], span = d.tBase[idx[idx.length - 1]] - c;
  const scale = d.spread && idx.length > 1 ? Math.max(0.1, 1 + dt / Math.max(span, 0.02)) : null;
  idx.forEach((i) => {
    const t = scale != null ? c + (d.tBase[i] - c) * scale : d.tBase[i] + dt;
    wps[i].t = +clamp(t, T_GAP * i, 1 - T_GAP * (n - 1 - i)).toFixed(4);
  });
  rebuildPath();
}
function speedSetFromY(hit, e) {
  if (hit.kind === "snode") return seriesSetFromY(hit, e);
  const r = $("speedCv").getBoundingClientRect(), g = speedGeom();
  const v = Math.max(0, ((g.y0 - (e.clientY - r.top)) / (g.y0 - g.y1)) * speedYMax);
  const wps = pathData.waypoints;
  if (hit.kind === "hout" || hit.kind === "hin") {
    const w = wps[hit.i], out = hit.kind === "hout", vv = +Math.max(v, 0.02).toFixed(3);
    // sideways = influence (how far the ease reaches along the stretch)
    const tx = (e.clientX - r.left - g.x0) / (g.x1 - g.x0);
    const hseg = out ? speedDrag.hr : speedDrag.hl;
    if (hseg > 0) {
      const infl = +clamp(out ? (tx - wpT[hit.i]) / hseg : (wpT[hit.i] - tx) / hseg, 0.02, 0.95).toFixed(3);
      if (out) w.io = infl; else w.ii = infl;
    }
    if (speedDrag.solo) { // Alt / Cmd: only this side's speed moves, the other keeps what it had
      if (w.v == null) w.v = +speedDrag.v0.toFixed(3);
      if (w.vb == null) w.vb = +speedDrag.vi0.toFixed(3);
      if (out) w.v = vv; else w.vb = vv;
    } else { w.v = vv; delete w.vb; }
  } else if (hit.kind === "node") {
    if (speedDrag.group && speedDrag.group.length > 1) {
      const dv = v - speedDrag.base[hit.i];
      speedDrag.group.forEach((i) => { wps[i].v = +Math.max(speedDrag.base[i] + dv, 0.02).toFixed(3); delete wps[i].vb; });
    } else {
      wps[hit.i].v = +Math.max(v, 0.02).toFixed(3);
      delete wps[hit.i].vb;
    }
  } else {
    // a stretch's speed sets how long it takes; the other stretches keep their own times
    const T = speedDrag.T.slice();
    T[hit.i] = Math.max((speedDrag.T[hit.i] * speedDrag.vDown) / Math.max(v, 0.08), 0.4); // relative: grabbing the curve does not make it jump
    const total = T.reduce((a, b) => a + b, 0);
    let acc = 0;
    for (let k = 0; k < T.length - 1; k++) { acc += T[k]; wps[k + 1].t = +(acc / total).toFixed(4); }
    pathData.duration = +total.toFixed(1);
  }
  rebuildPath();
}
// Double-click a dot: type exact numbers instead of dragging. An in-page box (window.prompt() does not work in the Claude pane).
let valBox = null;
// After Effects interpolation presets on the speed graph: Easy ease (F9), Easy ease in (Shift+F9), Easy ease out (Ctrl/Cmd+Shift+F9), Linear
function applyInterp(idx, kind) {
  const wps = pathData.waypoints, n = wps.length, m = speedModel();
  if (!m) return;
  const F = 0.02; // a tiny speed instead of a dead stop, so the curve stays well-behaved
  idx.forEach((i) => {
    const w = wps[i], nd = m.nodes[i], curOut = +nd.v.toFixed(3), curIn = +nd.vi.toFixed(3);
    if (kind === "ease") { w.v = F; delete w.vb; w.io = w.ii = 0.333; }
    else if (kind === "easein") { if (i === 0) return; w.v = w.v ?? curOut; w.vb = F; w.ii = 0.333; }
    else if (kind === "easeout") { if (i === n - 1) return; w.vb = w.vb ?? w.v ?? curIn; w.v = F; w.io = 0.333; }
    else if (kind === "linear") {
      const sOut = i < n - 1 ? m.segs[i].v : null, sIn = i > 0 ? m.segs[i - 1].v : null;
      w.v = +(sOut ?? sIn).toFixed(3); w.vb = +(sIn ?? sOut).toFixed(3);
      if (Math.abs(w.v - w.vb) < 1e-6) delete w.vb;
      w.io = w.ii = 0.333;
    }
  });
  save(); rebuildPath(); speedDirty = true;
  hudFlash({ ease: "Easy ease", easein: "Easy ease in", easeout: "Easy ease out", linear: "Linear" }[kind] + (idx.length > 1 ? " · " + idx.length + " chapters" : ""));
}
window.addEventListener("keydown", (e) => {
  if (!AUTHOR || !speedOn || gTab !== "speed" || e.key !== "F9" || /^(INPUT|TEXTAREA)$/.test(document.activeElement?.tagName)) return;
  const idx = gSel.size ? [...gSel] : selected >= 0 ? [selected] : [];
  if (!idx.length) return hudFlash("Select a chapter first");
  e.preventDefault();
  applyInterp(idx, e.shiftKey ? (e.ctrlKey || e.metaKey ? "easeout" : "easein") : "ease");
});
function closeValBox() { if (valBox) valBox.hidden = true; }
function openValBox(h, e) {
  const wps = pathData.waypoints, n = wps.length, i = h.i, w = wps[i], dur = Math.max(pathData.duration, 1);
  if (!valBox) {
    valBox = document.createElement("div");
    valBox.id = "valBox";
    valBox.style.cssText = "position:fixed;z-index:6;padding:10px 12px;border-radius:10px;background:#141416f7;border:1px solid #ffffff33;color:#f3efe8;font:12px Geist, system-ui;backdrop-filter:blur(14px);box-shadow:0 8px 28px #0008;min-width:170px";
    document.body.appendChild(valBox);
    valBox.addEventListener("keydown", (ev) => { ev.stopPropagation(); if (ev.key === "Escape") closeValBox(); });
    valBox.addEventListener("pointerdown", (ev) => ev.stopPropagation());
  }
  const fields = [];
  if (gTab === "speed") {
    // same as After Effects' Keyframe Velocity box: speed and influence for the incoming and the outgoing side
    const nd = speedModel().nodes[i];
    if (i > 0) { fields.push({ k: "vi", label: "Speed in (m/s)", val: nd.vi, dec: 2 }); fields.push({ k: "ii", label: "Influence in (%)", val: nd.ii * 100, dec: 1 }); }
    if (i < n - 1) { fields.push({ k: "vo", label: "Speed out (m/s)", val: nd.v, dec: 2 }); fields.push({ k: "io", label: "Influence out (%)", val: nd.io * 100, dec: 1 }); }
  }
  else if (gTab === "look") {
    const ser = seriesModel("look");
    ser.forEach((sr) => fields.push({ k: sr.key, label: sr.key === "yaw" ? "Heading (°)" : "Tilt (°)", val: sr.nodes[i].v, dec: 1 }));
  } else fields.push({ k: "y", label: "Height Y (m)", val: w.p[1], dec: 2 });
  // exact position in the scene (metres): X and Z across the floor, Y up
  fields.push({ k: "x", label: "Position X (m)", val: w.p[0], dec: 2 });
  if (gTab !== "height") fields.push({ k: "y", label: "Position Y (m)", val: w.p[1], dec: 2 });
  fields.push({ k: "z", label: "Position Z (m)", val: w.p[2], dec: 2 });
  if (i > 0 && i < n - 1) fields.push({ k: "t", label: "Time (s)", val: wpT[i] * dur, dec: 1 });
  const grp = gSel.size > 1 && gSel.has(i) ? [...gSel] : [i];
  valBox.innerHTML = "<div style='opacity:.7;margin-bottom:6px'>Chapter " + (i + 1) + (grp.length > 1 ? " + " + (grp.length - 1) + " selected" : "") + "</div>" +
    fields.map((f) => "<label style='display:flex;justify-content:space-between;align-items:center;gap:10px;margin:4px 0'>" + f.label + "<input data-k='" + f.k + "' type='number' step='any' value='" + f.val.toFixed(f.dec) + "' style='width:76px;height:26px;border-radius:6px;border:1px solid #ffffff2a;background:#0e0e10;color:#f3efe8;font-size:13px;padding:0 6px'></label>").join("") +
    "<div style='display:flex;gap:6px;margin-top:8px'><button data-a='ok' style='flex:1;height:26px;border-radius:6px;border:0;background:#f3efe8;color:#141416;font-weight:600;cursor:pointer'>Set</button>" +
    (gTab === "speed" ? "<button data-a='auto' style='height:26px;border-radius:6px;border:1px solid #ffffff33;background:none;color:#f3efe8;cursor:pointer'>Auto</button>" : "") +
    "<button data-a='x' style='height:26px;border-radius:6px;border:1px solid #ffffff33;background:none;color:#f3efe8;cursor:pointer'>✕</button></div>";
  const ins = [...valBox.querySelectorAll("input")];
  const done = (auto) => {
    if (auto) { grp.forEach((j) => { const x = wps[j]; delete x.v; delete x.vb; delete x.io; delete x.ii; }); save(); rebuildPath(); closeValBox(); return hudFlash("Back to automatic"); }
    ins.forEach((inp, q) => {
      const f = fields[q], val = parseFloat(inp.value);
      if (!isFinite(val) || Math.abs(val - +f.val.toFixed(f.dec)) < 1e-9) return;
      if (f.k === "t") wps[i].t = +clamp(val / dur, T_GAP * i, 1 - T_GAP * (n - 1 - i)).toFixed(4);
      else grp.forEach((j) => {
        const x = wps[j];
        if (f.k === "vo" || f.k === "vi") {
          const nd0 = speedModel().nodes[j], sv = (k) => +Math.max(k, 0).toFixed(3);
          const out = f.k === "vo" ? sv(val) : x.v ?? +nd0.v.toFixed(3), inn = f.k === "vi" ? sv(val) : x.vb ?? x.v ?? +nd0.vi.toFixed(3);
          x.v = out; if (Math.abs(inn - out) < 1e-6) delete x.vb; else x.vb = inn;
        } else if (f.k === "io") x.io = +clamp(val / 100, 0.02, 0.95).toFixed(3);
        else if (f.k === "ii") x.ii = +clamp(val / 100, 0.02, 0.95).toFixed(3);
        else if (f.k === "x") x.p[0] = +val.toFixed(3);
        else if (f.k === "y") x.p[1] = +val.toFixed(3);
        else if (f.k === "z") x.p[2] = +val.toFixed(3);
        else {
          _ge.setFromQuaternion(_gq.set(...x.q), "YXZ");
          if (f.k === "yaw") _ge.y = val / R2D; else _ge.x = clamp(val, -85, 85) / R2D;
          _ge.z = 0;
          x.q = _gq.setFromEuler(_ge).toArray().map((c) => +c.toFixed(6));
        }
      });
    });
    save(); rebuildPath(); speedDirty = true; closeValBox();
  };
  if (gTab === "speed") {
    const row = document.createElement("div");
    row.style.cssText = "display:flex;flex-wrap:wrap;gap:4px;margin-top:8px";
    [["ease", "Easy ease"], ["easein", "Ease in"], ["easeout", "Ease out"], ["linear", "Linear"]].forEach(([k, t]) => row.insertAdjacentHTML("beforeend", "<button data-a='i:" + k + "' style='height:24px;padding:0 8px;border-radius:6px;border:1px solid #ffffff33;background:none;color:#f3efe8;cursor:pointer;font-size:11px'>" + t + "</button>"));
    valBox.appendChild(row);
  }
  valBox.onclick = (ev) => { const a = ev.target.closest("button")?.dataset.a; if (a === "ok") done(false); else if (a === "auto") done(true); else if (a === "x") closeValBox(); else if (a && a.startsWith("i:")) { applyInterp(grp, a.slice(2)); closeValBox(); } };
  ins.forEach((inp) => inp.addEventListener("keydown", (ev) => { if (ev.key === "Enter") done(false); }));
  valBox.hidden = false;
  valBox.style.left = Math.max(8, Math.min(e.clientX - 90, innerWidth - 200)) + "px";
  valBox.style.top = Math.max(8, e.clientY - valBox.offsetHeight - 16) + "px";
  ins[0].focus(); ins[0].select();
}
// the graph panel is as tall as you like (drag its top edge), like After Effects' graph editor
(function () {
  if (!AUTHOR) return;
  try { const v = +localStorage.getItem("china26-gph"); if (v >= 160) document.documentElement.style.setProperty("--gph", v + "px"); } catch {}
  const panel = document.getElementById("speedPanel");
  if (!panel) return;
  const grip = document.createElement("div");
  grip.id = "speedGrip";
  grip.title = "Drag to make the graph taller or shorter";
  panel.prepend(grip);
  grip.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    const y0 = e.clientY, h0 = panel.getBoundingClientRect().height;
    try { grip.setPointerCapture(e.pointerId); } catch {}
    const mv = (ev) => {
      const h = Math.round(Math.max(160, Math.min(innerHeight * 0.7, h0 + (y0 - ev.clientY))));
      document.documentElement.style.setProperty("--gph", h + "px");
      speedDirty = true;
    };
    const up = () => { grip.removeEventListener("pointermove", mv); grip.removeEventListener("pointerup", up); try { localStorage.setItem("china26-gph", parseInt(getComputedStyle(document.documentElement).getPropertyValue("--gph"))); } catch {} };
    grip.addEventListener("pointermove", mv);
    grip.addEventListener("pointerup", up);
  });
})();
function setSpeedPanel(on) {
  speedOn = !!on;
  document.body.classList.toggle("speedon", speedOn);
  $("speedBtn").classList.toggle("on", speedOn);
  $("speedPanel").hidden = !speedOn;
  speedDirty = true;
  if (speedOn) requestAnimationFrame(drawSpeed);
}
if (AUTHOR) {
  $("speedBtn").hidden = false;
  $("speedBtn").addEventListener("click", () => setSpeedPanel(!speedOn));
  $("speedX").addEventListener("click", () => setSpeedPanel(false));
  $("gtSpeed").addEventListener("click", () => setGraphTab("speed"));
  $("gtLook").addEventListener("click", () => setGraphTab("look"));
  $("gtHeight").addEventListener("click", () => setGraphTab("height"));
  $("speedReset").addEventListener("click", () => {
    let any = false;
    pathData.waypoints.forEach((w) => { if (w.v != null || w.vb != null || w.io != null || w.ii != null) { delete w.v; delete w.vb; delete w.io; delete w.ii; any = true; } });
    if (any) { save(); rebuildPath(); hudFlash("All chapter speeds and handles back to automatic"); } else hudFlash("Nothing to reset");
  });
  const cv = $("speedCv");
  cv.addEventListener("pointerdown", (e) => {
    const hit = speedPick(e);
    const rr0 = cv.getBoundingClientRect(), cx = e.clientX - rr0.left, cy = e.clientY - rr0.top;
    if (!hit) {
      // empty space: drag a box to select several points
      e.preventDefault();
      speedDrag = { kind: "marquee", x0: cx, y0: cy, x1: cx, y1: cy, add: e.shiftKey, moved: false };
      try { cv.setPointerCapture(e.pointerId); } catch {}
      return;
    }
    e.preventDefault();
    if ((hit.kind === "node" || hit.kind === "snode") && e.shiftKey) {
      // Shift + click a dot: add it to / take it off the selection
      if (!gSel.size && selected >= 0) gSel.add(selected);
      if (gSel.has(hit.i)) gSel.delete(hit.i); else gSel.add(hit.i);
      speedDirty = true;
      return;
    }
    const m = speedModel();
    const nd = m.nodes[hit.i];
    speedDrag = { ...hit, sx: e.clientX, sy: e.clientY, tBase: wpT.slice(), spread: e.altKey || e.metaKey, T: m.segs.map((s) => s.T), L: m.segs.map((s) => s.L), moved: false, solo: e.altKey || e.metaKey, hr: nd ? nd.hr : 0, hl: nd ? nd.hl : 0, v0: nd ? nd.v : 0, vi0: nd ? nd.vi : 0 };
    try { cv.setPointerCapture(e.pointerId); } catch {}
    if (hit.kind === "seg") { const rr = cv.getBoundingClientRect(), gg = speedGeom(); speedDrag.vDown = Math.max(0.05, ((gg.y0 - (e.clientY - rr.top)) / (gg.y0 - gg.y1)) * speedYMax); }
    if (hit.kind === "node" || hit.kind === "snode") {
      if (!gSel.has(hit.i)) gSel = new Set([hit.i]);
      if (gSel.size > 1) { speedDrag.group = [...gSel]; speedDrag.base = graphBase(hit); }
      selectPoint(hit.i);
    }
    if (hit.kind === "hout" || hit.kind === "hin") hudFlash(speedDrag.solo ? "One side only" : "Sideways = influence · up / down = speed (Alt / ⌘ = one side only)");
    speedDirty = true;
  });
  cv.addEventListener("pointermove", (e) => {
    if (speedDrag && speedDrag.kind === "marquee") {
      const rr = cv.getBoundingClientRect();
      speedDrag.x1 = e.clientX - rr.left; speedDrag.y1 = e.clientY - rr.top;
      if (Math.hypot(speedDrag.x1 - speedDrag.x0, speedDrag.y1 - speedDrag.y0) > 4) speedDrag.moved = true;
      speedDirty = true;
      return;
    }
    if (speedDrag && (speedDrag.kind === "node" || speedDrag.kind === "snode")) {
      // a dot moves one way at a time: sideways = in time, up / down = its value
      if (!speedDrag.axis) {
        const dx = e.clientX - speedDrag.sx, dy = e.clientY - speedDrag.sy;
        if (Math.hypot(dx, dy) < 5) return;
        speedDrag.axis = Math.abs(dx) > Math.abs(dy) ? "x" : "y";
      }
      speedDrag.moved = true;
      if (speedDrag.axis === "x") speedTimeFromX(speedDrag, e); else speedSetFromY(speedDrag, e);
      return;
    }
    if (speedDrag) { speedDrag.moved = true; speedSetFromY(speedDrag, e); return; }
    const h = speedPick(e);
    const same = (!h && !speedHover) || (h && speedHover && h.kind === speedHover.kind && h.i === speedHover.i && h.key === speedHover.key);
    if (!same) { speedHover = h; speedDirty = true; }
    cv.style.cursor = h ? (h.kind === "node" || h.kind === "snode" ? "move" : "ns-resize") : "default";
  });
  const up = () => {
    const d = speedDrag;
    if (d && d.kind === "marquee") {
      const x0 = Math.min(d.x0, d.x1), x1 = Math.max(d.x0, d.x1), y0 = Math.min(d.y0, d.y1), y1 = Math.max(d.y0, d.y1);
      if (d.moved) {
        const hits = [...new Set(graphNodeSpots().filter((p) => p.x >= x0 && p.x <= x1 && p.y >= y0 && p.y <= y1).map((p) => p.i))];
        gSel = d.add ? new Set([...gSel, ...hits]) : new Set(hits);
        if (hits.length) selectPoint(hits[0]);
        hudFlash(hits.length ? hits.length + (hits.length === 1 ? " chapter selected" : " chapters selected · drag any of them to move them together") : "No chapters in the box");
      } else if (!d.add) gSel = new Set();
    } else if (d && d.moved) save();
    speedDrag = null;
    speedDirty = true;
  };
  cv.addEventListener("pointerup", up);
  cv.addEventListener("pointercancel", up);
  cv.addEventListener("pointerleave", () => { if (!speedDrag && speedHover) { speedHover = null; speedDirty = true; } });
  cv.addEventListener("dblclick", (e) => {
    const h = speedPick(e);
    if (!h) return;
    const w = pathData.waypoints[h.i];
    if (h.kind === "node" || h.kind === "snode") openValBox(h, e);
    else if (h.kind === "hout" || h.kind === "hin") { delete w.io; delete w.ii; delete w.vb; delete w.v; save(); rebuildPath(); hudFlash("Handles back to automatic"); }
  });
  window.addEventListener("resize", () => { speedDirty = true; });
}

// Auto-pace: spread the points over a total time so the camera never moves or turns faster than a comfortable rate.
// Each stretch gets time for the distance it covers PLUS time for how far the view has to turn.
const PACE_SPEED = 1.1; // metres per second of travel
const PACE_TURN = 18; // degrees per second of turning
function autoPace(total) {
  const wps = pathData.waypoints, n = wps.length;
  if (!curve || n < 3) return hudFlash("Need at least 3 chapters to pace");
  const len = curve.getLength();
  const raw = [];
  let maxRate = 0;
  for (let i = 0; i < n - 1; i++) {
    const L = (wpU[i + 1] - wpU[i]) * len;
    const ang = (2 * Math.acos(Math.min(1, Math.abs(rotQ[i].dot(rotQ[i + 1])))) * 180) / Math.PI;
    const t0 = curve.getTangentAt(wpU[i]), t1 = curve.getTangentAt(Math.min(wpU[i + 1], 0.9999));
    const head = (Math.acos(clamp(t0.dot(t1), -1, 1)) * 180) / Math.PI; // how much the direction of travel bends
    raw.push(Math.max(L / PACE_SPEED + ang / PACE_TURN + head / (PACE_TURN * 2), 1.2));
  }
  delete wps[n - 1].t;
  const sum = raw.reduce((a, b) => a + b, 0), k = total / sum;
  let acc = 0;
  for (let i = 0; i < n - 1; i++) {
    const T = raw[i] * k;
    const ang = (2 * Math.acos(Math.min(1, Math.abs(rotQ[i].dot(rotQ[i + 1])))) * 180) / Math.PI;
    maxRate = Math.max(maxRate, ang / T);
    acc += T;
    if (i + 1 < n - 1) wps[i + 1].t = +(acc / total).toFixed(4);
  }
  pathData.duration = +total.toFixed(1);
  save();
  rebuildPath();
  hudFlash("Paced to " + fmtT(total) + " · fastest turn " + Math.round(maxRate) + "°/s");
}
if (AUTHOR) {
  $("paceBtn").hidden = false;
  // An in-page box instead of window.prompt(), which some browsers (including the Claude pane) don't support.
  const pp = document.createElement("div");
  pp.id = "pacePanel";
  pp.hidden = true;
  pp.innerHTML = '<div>Total tour length</div><div class="pRow"><input id="paceMin" type="number" min="0" max="20" value="2" inputmode="numeric"><span>min</span><input id="paceSec" type="number" min="0" max="59" value="10" inputmode="numeric"><span>sec</span></div><div class="pRow"><button id="paceGo">Pace it</button><button id="paceX">Cancel</button></div>';
  document.body.appendChild(pp);
  const paceClose = () => { pp.hidden = true; $("paceBtn").classList.remove("on"); };
  $("paceBtn").addEventListener("click", () => {
    if (!pp.hidden) return paceClose();
    const d = Math.round(pathData.duration < 120 ? 130 : pathData.duration);
    $("paceMin").value = Math.floor(d / 60);
    $("paceSec").value = d % 60;
    pp.hidden = false;
    // sit directly under the Auto-pace button (left edges lined up), kept inside the window
    const br = $("paceBtn").getBoundingClientRect();
    pp.style.right = "auto";
    pp.style.top = Math.round(br.bottom + 8) + "px";
    pp.style.left = Math.round(Math.max(12, Math.min(br.left, innerWidth - pp.offsetWidth - 12))) + "px";
    $("paceBtn").classList.add("on");
    $("paceMin").select();
  });
  const paceApply = () => {
    const s = (Number($("paceMin").value) || 0) * 60 + (Number($("paceSec").value) || 0);
    if (s < 20 || s > 1200) return hudFlash("Pick a length between 0:20 and 20:00");
    paceClose();
    autoPace(s);
  };
  $("paceGo").addEventListener("click", paceApply);
  $("paceX").addEventListener("click", paceClose);
  pp.addEventListener("keydown", (e) => { e.stopPropagation(); if (e.key === "Enter") paceApply(); if (e.key === "Escape") paceClose(); });
  pp.addEventListener("keyup", (e) => e.stopPropagation());
}

// "Preview as visitor": hide every author tool and show exactly what a visitor gets (tour mode, chapters menu, plain timeline)
function setPreview(on) {
  if (!AUTHOR || preview === on) return;
  if (on && editing) setEditing(false);
  if (on) { motionBeforePreview = motionOn; setMotion(false); } else if (motionBeforePreview) { motionBeforePreview = false; setMotion(true); }
  preview = on;
  const pb = $("ptsBtn");
  document.body.classList.toggle("author", !on);
  document.body.classList.toggle("previewing", on);
  $("prevBtn").classList.toggle("on", on);
  $("editBtn").hidden = on;
  $("author").hidden = on;
  pb.textContent = on ? "Chapters" : "Chapters";
  pb.classList.remove("on");
  if (on) {
    $("pts").hidden = true;
    selectPoint(-1);
    if (curve) {
      // Preview opens in free explore, right where the camera is standing (visitors can start the tour from the timeline)
      if (mode === "tour") setMode("free");
      playing = false;
      $("playBtn").textContent = "▶";
    }
    renderChapters();
  } else {
    pb.hidden = false;
    $("pts").hidden = true;
    if (mode === "tour") setMode("free");
    rebuildPath();
    hudFlash("Back to editing");
  }
  updateHud();
}
if (AUTHOR) {
  $("prevBtn").hidden = false;
  $("prevBtn").addEventListener("click", () => setPreview(!preview));
}
window.__tour = { samplePathT, autoPace, setPreview, rebuildPath, overlay, markers, diagv: () => diag, scene, renderer, camera, mesh, pathData, setMode, get mode() { return mode; }, setEditing };
