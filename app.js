// Svalbard coherence map. Structure and controls follow the svalbard-crevasse-map site so
// the two viewers can merge; tiles here are pre-rendered gray WebP (γ stretched over
// meta.displayRange), so no client-side recoloring is needed.

const BASEMAP =
  "https://geodata.npolar.no/arcgis/rest/services/Basisdata/NP_Basiskart_Svalbard_WMTS_3857/MapServer/tile/{z}/{y}/{x}";
const SPEEDS = [0.5, 1, 2, 4];
const SVALBARD = [[76.35, 9.5], [80.85, 33.5]];

const $ = (id) => document.getElementById(id);
const isWide = () => window.matchMedia("(min-width: 720px)").matches;
const fetchJson = (url) => fetch(url).then((r) => {
  if (!r.ok) throw new Error(`${url}: ${r.status}`);
  return r.json();
});
const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

const state = {
  winter: null,
  method: "thresholded",
  speed: 1,
  playing: false,
  outlines: false,
  lines: false,
  opacity: 1,
  glacier: null, // index into glaciers
  lineIndex: 0,
};
let meta = null;
let glaciers = [];
let profile = null; // per-glacier JSON of the selected glacier

// Winters are labelled by their spring year (Nov 2025–Apr 2026 = 2026).
const winterLabel = (w) => String(w);

// ---------- URL state ----------
function readHash() {
  const p = new URLSearchParams(location.hash.slice(1));
  const num = (k) => (p.has(k) && Number.isFinite(+p.get(k)) ? +p.get(k) : null);
  return { winter: num("y"), outlines: p.get("o"), lines: p.get("l"), glacier: p.get("g"), view: p.get("v") };
}
let hashTimer = null;
function writeHash() {
  clearTimeout(hashTimer);
  hashTimer = setTimeout(() => {
    const c = map.getCenter();
    const p = new URLSearchParams({ y: state.winter, v: `${map.getZoom()}/${c.lat.toFixed(4)}/${c.lng.toFixed(4)}` });
    if (state.outlines) p.set("o", "1");
    if (state.lines) p.set("l", "1");
    if (state.glacier !== null) p.set("g", glaciers[state.glacier].id);
    history.replaceState(null, "", `#${p.toString().replaceAll("%2F", "/")}`);
  }, 250);
}

// ---------- Map ----------
const map = L.map("map", { zoomControl: false, minZoom: 4, maxZoom: 15, zoomSnap: 0.5 });
L.control.zoom({ position: "bottomright" }).addTo(map);
map.attributionControl.setPrefix(false);
L.tileLayer(BASEMAP, {
  maxZoom: 15,
  attribution: '© <a href="https://www.npolar.no" target="_blank" rel="noopener">Norsk Polarinstitutt</a>',
}).addTo(map);
map.createPane("coherence").style.zIndex = 350;
map.createPane("centerlines").style.zIndex = 420;
map.createPane("outlines").style.zIndex = 430;
const outlineRenderer = L.canvas({ pane: "outlines", padding: 0.2 });
const lineRenderer = L.canvas({ pane: "centerlines", padding: 0.2 });

// ---------- Coherence tiles ----------
let tileIndex = null;
const CoherenceLayer = L.TileLayer.extend({
  // Tiles that the build dropped (fully transparent) are never requested.
  createTile(coords, done) {
    if (!tileIndex?.[coords.z]?.has(`${coords.x},${coords.y}`)) {
      const empty = document.createElement("img");
      queueMicrotask(() => done(null, empty));
      return empty;
    }
    return L.TileLayer.prototype.createTile.call(this, coords, done);
  },
});

const layers = new Map(); // "method/winter" → layer
function coherenceLayer(method, winter) {
  const key = `${method}/${winter}`;
  if (!layers.has(key)) {
    const layer = new CoherenceLayer(`data/tiles/${key}/{z}/{x}/{y}.webp`, {
      pane: "coherence", className: "coherence-layer",
      minNativeZoom: meta.minNativeZoom, maxNativeZoom: meta.maxNativeZoom, maxZoom: 15,
      bounds: L.latLngBounds(SVALBARD).pad(0.1), keepBuffer: 1, opacity: 0, updateWhenZooming: false,
    });
    layer.on("loading load", updateLoading);
    layers.set(key, layer);
  }
  return layers.get(key);
}

// Every winter of the shown composite stays attached (hidden ones at opacity 0) once the
// first view has loaded, so dragging the slider swaps instantly. Before that, only the shown
// winter is attached so the first view loads fast.
let preload = false;
function syncLayers() {
  const keep = new Set(preload ? meta.winters : [state.winter]);
  for (const [key, layer] of layers) {
    const [method, winter] = key.split("/");
    if ((method !== state.method || !keep.has(+winter)) && map.hasLayer(layer)) layer.remove();
  }
  for (const winter of keep) {
    const layer = coherenceLayer(state.method, winter);
    if (!map.hasLayer(layer)) layer.addTo(map);
    const shown = winter === state.winter;
    layer.setOpacity(shown ? state.opacity : 0);
    layer.setZIndex(shown ? 2 : 1);
  }
  updateLoading();
}

function updateLoading() {
  const layer = layers.get(`${state.method}/${state.winter}`);
  $("controls").classList.toggle("loading", Boolean(layer && map.hasLayer(layer) && layer.isLoading()));
  if (!preload && layer && !layer.isLoading()) {
    preload = true;
    setTimeout(syncLayers, 300);
  }
}

function showWinter(winter) {
  state.winter = winter;
  syncLayers();
  $("year").value = meta.winters.indexOf(winter);
  const label = $("year-label");
  label.textContent = winterLabel(winter);
  if (meta.partialWinters.includes(winter)) {
    const span = document.createElement("span");
    span.className = "partial";
    span.textContent = "partial";
    label.append(span);
  }
  for (const span of $("year-ticks").children) span.classList.toggle("on", +span.dataset.winter === winter);
  if (profile) drawPanelData();
  writeHash();
}

function setOpacity(value) {
  state.opacity = value;
  $("opacity").value = value;
  const layer = layers.get(`${state.method}/${state.winter}`);
  layer?.setOpacity(value);
}

// ---------- Glacier outlines and hit testing (shared with the crevasse map) ----------
let outlines = null;
let outlinesPromise = null;
function loadOutlines() {
  outlinesPromise ??= fetchJson("data/outlines.json").then(({ quantum, outlines: encoded }) => {
    outlines = encoded.map((rings) => {
      const bbox = [Infinity, Infinity, -Infinity, -Infinity];
      const decoded = rings.map((flat) => {
        const ring = new Float64Array(flat.length);
        let x = 0, y = 0;
        for (let k = 0; k < flat.length; k += 2) {
          x += flat[k]; y += flat[k + 1];
          ring[k] = x * quantum; ring[k + 1] = y * quantum;
          if (ring[k] < bbox[0]) bbox[0] = ring[k];
          if (ring[k + 1] < bbox[1]) bbox[1] = ring[k + 1];
          if (ring[k] > bbox[2]) bbox[2] = ring[k];
          if (ring[k + 1] > bbox[3]) bbox[3] = ring[k + 1];
        }
        return ring;
      });
      return { rings: decoded, bbox };
    });
    return outlines;
  });
  return outlinesPromise;
}

function latLngs(index) {
  return outlines[index].rings.map((ring) => {
    const out = [];
    for (let k = 0; k < ring.length; k += 2) out.push(L.Projection.SphericalMercator.unproject(L.point(ring[k], ring[k + 1])));
    return out;
  });
}

// Even-odd ray casting over all rings, so nunatak holes are excluded.
function glacierAt(latlng) {
  const p = L.Projection.SphericalMercator.project(latlng);
  let hit = null;
  outlines.forEach((g, index) => {
    const [x0, y0, x1, y1] = g.bbox;
    if (p.x < x0 || p.x > x1 || p.y < y0 || p.y > y1) return;
    let inside = false;
    for (const r of g.rings) {
      for (let a = 0, b = r.length - 2; a < r.length; b = a, a += 2) {
        const crosses = (r[a + 1] > p.y) !== (r[b + 1] > p.y);
        if (crosses && p.x < ((r[b] - r[a]) * (p.y - r[a + 1])) / (r[b + 1] - r[a + 1]) + r[a]) inside = !inside;
      }
    }
    // Glaciers are ordered largest first; a later (smaller) hit is the more specific one.
    if (inside) hit = index;
  });
  return hit;
}

const OUTLINE = { color: "#e6e9ed", weight: 1, opacity: 0.7, fill: false, interactive: false };
const SELECTED = { color: "#ff7b5c", weight: 2.5, opacity: 1, fillColor: "#ff7b5c", fillOpacity: 0.08, interactive: false };
let outlineLayer = null;
let selectedLayer = null;

async function setOutlines(on) {
  state.outlines = on;
  $("outline-toggle").checked = on;
  writeHash();
  if (!on) { outlineLayer?.remove(); return; }
  await loadOutlines();
  if (!state.outlines) return;
  outlineLayer ??= L.layerGroup(outlines.map((_, i) => L.polygon(latLngs(i), { ...OUTLINE, renderer: outlineRenderer })));
  outlineLayer.addTo(map);
  selectedLayer?.bringToFront();
}

// ---------- Centerlines ----------
let lineLayer = null;
async function setLines(on) {
  state.lines = on;
  $("lines-toggle").checked = on;
  $("lines-key").hidden = !on;
  writeHash();
  if (!on) { lineLayer?.remove(); return; }
  if (!lineLayer) {
    const data = await fetchJson("data/centerlines.geojson");
    lineLayer = L.geoJSON(data, {
      renderer: lineRenderer, interactive: false,
      style: (f) => ({ color: f.properties.source === "jog" ? css("--jog") : css("--rgi7"), weight: f.properties.is_main ? 2 : 1.2, opacity: 0.9 }),
    });
  }
  if (state.lines) lineLayer.addTo(map);
}

// ---------- Glacier panel ----------
function surgeText(g) {
  if (!g.surges.length) return "None observed";
  return g.surges.map((s) => {
    if (!s.term || s.term === "n/a" || s.term === "Not observed") return `${s.onset}–?`;
    if (s.term === s.onset) return s.onset;
    return `${s.onset}–${s.term.toLowerCase()}`;
  }).join(", ");
}

async function selectGlacier(index, { zoom = false } = {}) {
  state.glacier = index;
  selectedLayer?.remove();
  selectedLayer = null;
  profile = null;
  if (index === null) {
    $("panel").hidden = true;
    writeHash();
    return;
  }
  retireHint();
  setHover(null);
  const g = glaciers[index];
  $("g-name").textContent = g.name ?? "Unnamed glacier";
  $("g-id").textContent = g.id;
  const rows = [["Area", `${g.area.toFixed(g.area < 10 ? 1 : 0)} km²`], ["Surges", surgeText(g)]];
  $("g-facts").replaceChildren(...rows.flatMap(([k, v]) => {
    const dt = document.createElement("dt");
    dt.textContent = k;
    const dd = document.createElement("dd");
    dd.textContent = v;
    return [dt, dd];
  }));
  $("profile").hidden = true;
  $("chart").replaceChildren();
  $("panel").style.transform = "";
  $("panel").hidden = false;
  if (outlines) selectedLayer = L.polygon(latLngs(index), { ...SELECTED, renderer: outlineRenderer }).addTo(map);
  writeHash();
  try {
    const data = await fetchJson(`data/profiles/${g.id}.json`);
    if (state.glacier !== index) return; // another glacier was picked meanwhile
    profile = data;
    state.lineIndex = 0;
    drawPanelData();
  } catch {
    $("chart").textContent = "No coherence data for this glacier.";
  }
  // Frame the glacier only now that the sheet has its final size, in the part of the map it
  // leaves visible.
  if (selectedLayer && state.glacier === index) {
    if (zoom === "instant") map.fitBounds(selectedLayer.getBounds(), { maxZoom: 12, ...panelPadding() });
    else if (zoom) map.flyToBounds(selectedLayer.getBounds(), { maxZoom: 12, duration: 0.6, ...panelPadding() });
  }
}

// Keep a fitted glacier clear of the side card (wide screens) or bottom sheet (phones).
function panelPadding() {
  const panel = $("panel").getBoundingClientRect();
  return isWide()
    ? { paddingTopLeft: [panel.right + 20, 20], paddingBottomRight: [20, 140] }
    : { paddingTopLeft: [20, 70], paddingBottomRight: [20, window.innerHeight - panel.top + 20] };
}

function gray(value) {
  const [low, high] = meta.displayRange;
  return Math.round(Math.min(1, Math.max(0, (value - low) / (high - low))) * 255);
}

function drawPanelData() {
  const lines = profile.lines;
  $("profile").hidden = lines.length === 0;
  if (lines.length) drawHeat(lines);
  drawChart();
}

// Distance × winter image along the chosen centerline.
function drawHeat(lines) {
  const picker = $("line-picker");
  if (picker.childElementCount !== (lines.length > 1 ? lines.length : 0)) {
    picker.replaceChildren(...(lines.length > 1 ? lines.map((line, i) => {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = line.is_main ? "Main" : `Trib. ${i}`;
      b.addEventListener("click", () => { state.lineIndex = i; drawPanelData(); });
      return b;
    }) : []));
  }
  [...picker.children].forEach((b, i) => b.classList.toggle("on", i === state.lineIndex));
  const line = lines[state.lineIndex];
  const rows = line.coherence[state.method];
  const winters = profile.winters;
  const nx = line.distance_km.length;
  const canvas = $("heat");
  canvas.width = nx;
  canvas.height = winters.length;
  const ctx = canvas.getContext("2d");
  const image = ctx.createImageData(nx, winters.length);
  rows.forEach((row, y) => row.forEach((value, x) => {
    if (value === null) return;
    const v = gray(value);
    image.data.set([v, v, v, 255], (y * nx + x) * 4);
  }));
  ctx.putImageData(image, 0, 0);
  $("heat-years").replaceChildren(...winters.map((w) => {
    const span = document.createElement("span");
    span.textContent = `’${String(w).slice(2)}`;
    span.classList.toggle("on", w === state.winter);
    return span;
  }));
  $("heat-length").textContent = `${line.distance_km[nx - 1].toFixed(1)} km`;
  canvas.onclick = (event) => {
    const rect = canvas.getBoundingClientRect();
    const y = Math.floor(((event.clientY - rect.top) / rect.height) * winters.length);
    if (winters[y] !== undefined) { stop(); showWinter(winters[y]); }
  };
}

// Mean coherence over the outline per winter, in the crevasse map's chart style.
function drawChart() {
  const W = 320, H = 118, m = { l: 34, r: 10, t: 8, b: 18 };
  const winters = profile.winters;
  const x = (i) => m.l + (i / (winters.length - 1)) * (W - m.l - m.r);
  const y = (v) => H - m.b - v * (H - m.t - m.b);
  const ns = "http://www.w3.org/2000/svg";
  const el = (tag, attrs, text) => {
    const n = document.createElementNS(ns, tag);
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
    if (text !== undefined) n.textContent = text;
    return n;
  };
  const svg = el("svg", { viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": "Mean coherence over the glacier by winter" });
  for (const t of [0, 0.5, 1]) {
    svg.append(el("line", { x1: m.l, x2: W - m.r, y1: y(t), y2: y(t), stroke: css("--rule"), "stroke-width": 0.5 }));
    svg.append(el("text", { x: m.l - 4, y: y(t) + 3, "text-anchor": "end", fill: css("--muted") }, t));
  }
  const yMid = (m.t + H - m.b) / 2;
  svg.append(el("text", { x: 9, y: yMid, transform: `rotate(-90 9 ${yMid})`, "text-anchor": "middle", fill: css("--muted") }, "Mean γ"));
  const iCur = winters.indexOf(state.winter);
  if (iCur >= 0) {
    svg.append(el("line", { x1: x(iCur), x2: x(iCur), y1: m.t, y2: H - m.b, stroke: css("--accent"), "stroke-width": 1, "stroke-dasharray": "3 2" }));
  }
  const series = (values, color, dashed) => {
    const parts = [];
    let run = [];
    values.forEach((v, i) => {
      if (v === null) { if (run.length) parts.push(run); run = []; return; }
      run.push(`${x(i)},${y(v)}`);
    });
    if (run.length) parts.push(run);
    for (const p of parts) {
      svg.append(el("polyline", { points: p.join(" "), fill: "none", stroke: color, "stroke-width": dashed ? 1 : 1.5, ...(dashed ? { "stroke-dasharray": "3 2" } : {}) }));
    }
  };
  const values = profile.mean[state.method];
  series(values, css("--line"), false);
  const slot = (W - m.l - m.r) / (winters.length - 1);
  winters.forEach((w, i) => {
    if (values[i] !== null) {
      svg.append(el("circle", { cx: x(i), cy: y(values[i]), r: i === iCur ? 3.5 : 2, fill: i === iCur ? css("--accent") : css("--line") }));
    }
    if (i % 2 === 1) svg.append(el("text", { x: x(i), y: H - 5, "text-anchor": "middle", fill: css("--muted") }, `’${String(w).slice(2)}`));
    const hit = el("rect", { class: "pt", x: x(i) - slot / 2, y: m.t, width: slot, height: H - m.t - m.b, fill: "transparent" });
    hit.append(el("title", {}, `${winterLabel(w)}: mean γ ${values[i] === null ? "–" : values[i].toFixed(2)}`));
    hit.addEventListener("click", () => { stop(); showWinter(w); });
    svg.append(hit);
  });
  $("chart").replaceChildren(svg);
}

// Drag the bottom sheet down to dismiss it (phones only; it is a side card otherwise).
function enableSheetDrag(panel) {
  let startY = null, startT = 0, dy = 0;
  panel.addEventListener("touchstart", (e) => {
    if (isWide() || panel.scrollTop > 0 || e.target === $("heat")) return;
    startY = e.touches[0].clientY;
    startT = e.timeStamp;
    dy = 0;
    panel.style.transition = "none";
  }, { passive: true });
  panel.addEventListener("touchmove", (e) => {
    if (startY === null) return;
    dy = e.touches[0].clientY - startY;
    if (dy <= 0) { panel.style.transform = ""; return; }
    e.preventDefault();
    panel.style.transform = `translateY(${dy}px)`;
  }, { passive: false });
  panel.addEventListener("touchend", (e) => {
    if (startY === null) return;
    startY = null;
    const velocity = dy / Math.max(e.timeStamp - startT, 1);
    panel.style.transition = "transform 0.18s ease-out";
    if (dy > 90 || (dy > 30 && velocity > 0.5)) {
      panel.style.transform = "translateY(110%)";
      setTimeout(() => {
        selectGlacier(null);
        panel.style.transition = "";
        panel.style.transform = "";
      }, 180);
    } else {
      panel.style.transform = "";
    }
  });
}

// ---------- Playback ----------
let timer = null;
const nextWinter = (w) => meta.winters[(meta.winters.indexOf(w) + 1) % meta.winters.length];
function step(delta = 1) {
  const ws = meta.winters;
  showWinter(ws[(ws.indexOf(state.winter) + delta + ws.length) % ws.length]);
}
function tick() {
  // Hold the frame until both the shown and the upcoming winter have their tiles.
  const current = layers.get(`${state.method}/${state.winter}`);
  const upcoming = layers.get(`${state.method}/${nextWinter(state.winter)}`);
  if (current?.isLoading() || upcoming?.isLoading()) return;
  step(1);
}
function play() {
  state.playing = true;
  $("play").classList.add("playing");
  $("play").setAttribute("aria-label", "Pause");
  preload = true;
  syncLayers();
  clearInterval(timer);
  timer = setInterval(tick, 1000 / state.speed);
}
function stop() {
  if (!state.playing) return;
  state.playing = false;
  $("play").classList.remove("playing");
  $("play").setAttribute("aria-label", "Play");
  clearInterval(timer);
}

// ---------- First-visit guidance ----------
function remembered(key) {
  try { return localStorage.getItem(key) === "1"; } catch { return false; }
}
function remember(key) {
  try { localStorage.setItem(key, "1"); } catch { /* storage unavailable */ }
}
const finePointer = window.matchMedia("(hover: hover) and (pointer: fine)");
const HINT_MIN_ZOOM = 7;
function maybeShowHint() {
  if (!$("hint").hidden || remembered("coherenceGlacierHintDone") || state.glacier !== null) return;
  if (map.getZoom() < HINT_MIN_ZOOM) return;
  $("hint-text").textContent = `${finePointer.matches ? "Click" : "Tap"} a glacier for details`;
  $("hint").hidden = false;
}
function retireHint() {
  $("hint").hidden = true;
  remember("coherenceGlacierHintDone");
}

// Hovering a glacier (mouse only) shows its outline faintly and a pointer cursor.
let hoverIndex = null;
let hoverLayer = null;
let hoverLatLng = null;
let hoverFrame = 0;
function setHover(index) {
  if (index === state.glacier) index = null;
  if (index === hoverIndex) return;
  hoverIndex = index;
  hoverLayer?.remove();
  hoverLayer = null;
  map.getContainer().classList.toggle("over-glacier", index !== null);
  if (index !== null) {
    hoverLayer = L.polygon(latLngs(index), { color: "#ff7b5c", weight: 1.5, opacity: 0.6, fill: false, interactive: false, renderer: outlineRenderer }).addTo(map);
  }
}
map.on("mousemove", (e) => {
  if (!finePointer.matches || !outlines || e.originalEvent.buttons) return;
  hoverLatLng = e.latlng;
  hoverFrame ||= requestAnimationFrame(() => {
    hoverFrame = 0;
    setHover(glacierAt(hoverLatLng));
  });
});
map.on("mouseout movestart", () => setHover(null));

// ---------- Init ----------
async function init() {
  const [m, g, idx] = await Promise.all([fetchJson("data/meta.json"), fetchJson("data/glaciers.json"), fetchJson("data/tiles.json")]);
  meta = m;
  glaciers = g;
  tileIndex = Object.fromEntries(Object.entries(idx).map(([z, xy]) => [z, new Set(xy.map(([x, y]) => `${x},${y}`))]));

  const h = readHash();
  $("year").min = 0;
  $("year").max = meta.winters.length - 1;
  $("year-ticks").replaceChildren(...meta.winters.map((w) => {
    const s = document.createElement("span");
    s.dataset.winter = w;
    s.textContent = `’${String(w).slice(2)}`;
    return s;
  }));
  $("opacity-label").textContent = `γ ${meta.displayRange[0]}–${meta.displayRange[1]}`;

  if (h.view) {
    const [z, lat, lng] = h.view.split("/").map(Number);
    map.setView([lat, lng], z);
  } else {
    map.fitBounds(SVALBARD);
  }
  state.method = meta.methods[0];
  // Default to the latest complete winter.
  const complete = meta.winters.filter((w) => !meta.partialWinters.includes(w));
  showWinter(meta.winters.includes(h.winter) ? h.winter : complete.at(-1));
  if (h.outlines === "1") setOutlines(true);
  if (h.lines === "1") setLines(true);
  if (h.glacier) {
    const i = glaciers.findIndex((gl) => gl.id === h.glacier);
    if (i >= 0) {
      await loadOutlines();
      selectGlacier(i, { zoom: h.view ? false : "instant" });
    }
  }

  map.attributionControl.addAttribution("Coherence: Sentinel-1 (ESA Copernicus), ASF HyP3");
  $("paper-link").href = `https://doi.org/${meta.paperDoi}`;
  $("paper-link").textContent = `Mannerfelt et al. (2025), doi:${meta.paperDoi}`;
  map.on("moveend", writeHash);
  map.on("zoomend", maybeShowHint);
  maybeShowHint();
  setTimeout(loadOutlines, 2500);
}

// ---------- Events ----------
$("year").addEventListener("input", (e) => { stop(); showWinter(meta.winters[+e.target.value]); });
$("opacity").addEventListener("input", (e) => setOpacity(+e.target.value));
$("play").addEventListener("click", () => (state.playing ? stop() : play()));
$("speed").addEventListener("click", () => {
  state.speed = SPEEDS[(SPEEDS.indexOf(state.speed) + 1) % SPEEDS.length];
  $("speed").textContent = `${state.speed}×`;
  $("speed").title = `${state.speed} winter${state.speed === 1 ? "" : "s"} per second`;
  if (state.playing) play();
});
$("layers-btn").addEventListener("click", () => {
  const open = $("layers").hidden;
  $("layers").hidden = !open;
  $("layers-btn").setAttribute("aria-expanded", open);
});
$("outline-toggle").addEventListener("change", (e) => setOutlines(e.target.checked));
$("lines-toggle").addEventListener("change", (e) => setLines(e.target.checked));
$("panel-close").addEventListener("click", () => selectGlacier(null));
$("about-btn").addEventListener("click", () => $("about").showModal());
$("hint-close").addEventListener("click", retireHint);
$("about").addEventListener("click", (e) => { if (e.target === $("about")) $("about").close(); });
map.on("click", async (e) => {
  if (!$("layers").hidden) {
    $("layers").hidden = true;
    $("layers-btn").setAttribute("aria-expanded", false);
    return;
  }
  await loadOutlines();
  const index = glacierAt(e.latlng);
  if (index !== state.glacier) selectGlacier(index, { zoom: true });
});
document.addEventListener("keydown", (e) => {
  if ($("about").open) return;
  if (e.key === "ArrowRight") { stop(); step(1); e.preventDefault(); }
  else if (e.key === "ArrowLeft") { stop(); step(-1); e.preventDefault(); }
  else if (e.key === " ") { state.playing ? stop() : play(); e.preventDefault(); }
  else if (e.key === "Escape") selectGlacier(null);
});
enableSheetDrag($("panel"));

new ResizeObserver(() => {
  document.documentElement.style.setProperty("--controls-h", `${isWide() ? 0 : $("controls").offsetHeight}px`);
}).observe($("controls"));

init().catch((err) => {
  console.error(err);
  document.body.insertAdjacentHTML("beforeend", `<p class="hint">Could not load map data.</p>`);
});
