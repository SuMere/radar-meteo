// Radar Meteo – applicazione principale.
import { SOURCES, KIND_LABEL, OM_START, OM_HIST_START, omEnd, omEndpoint } from './sources.js';
import { Rating, RATE_INTERVAL } from './rating.js';
import { safeFetch, store, el, clamp, floorTo, fmtAge, isoZ, parseShareHash, LAYERS, OVERLAYS, MIN, HOUR, DAY } from './util.js';

// GitHub Pages non può inviare frame-ancestors/X-Frame-Options (nel meta CSP è ignorato): niente iframe altrui.
if (window.top !== window.self) {
  document.body.replaceChildren(el('a', { href: location.href, target: '_blank', rel: 'noopener', text: 'Apri Radar Meteo' }));
  throw new Error('Radar Meteo non può essere incorporato in un iframe');
}

const FUTURE_MIN = 15 * 1440;        // orizzonte delle previsioni, in minuti
// Zoom della timeline: metà finestra in minuti. Preimpostati 1 h, 6 h, 1 g, 3 g, 7 g, 30 g;
// rotellina, pinch e +/− danno qualsiasi valore fra il primo e l'ultimo.
const SPANS = [30, 3 * 60, 12 * 60, 36 * 60, 84 * 60, 15 * 1440];
// Passo di «, », frecce e riproduzione, in minuti (0 = quello della fonte mostrata).
const STEPS = [0, 5, 10, 15, 30, 60, 180, 360, 1440];
const SLIDER_STEP = 5;               // minuti
const PREFS_KEY = 'radar-meteo.prefs.v1';
const MY_POS = 'La mia posizione'; // etichetta del 📍: nei link non va, per non rivelare dove si trova chi condivide
const $ = id => document.getElementById(id);
const byId = Object.fromEntries(SOURCES.map(s => [s.id, s]));
byId.openmeteo.fetch = omFetch; // la sonda rispetta la pausa dopo un 429

// ------------------------------------------------------------------ preferenze
const prefs = (() => {
  const p = store.get(PREFS_KEY, {});
  const num = (v, d) => (Number.isFinite(v) ? v : d);
  return {
    lat: clamp(num(p.lat, 45.0705), -85, 85),
    lon: clamp(num(p.lon, 7.6868), -180, 180),
    zoom: clamp(num(p.zoom, 8), 2, 14),
    place: typeof p.place === 'string' ? p.place.slice(0, 120) : 'Torino, Piemonte, Italia',
    opacity: clamp(num(p.opacity, 0.8), 0.1, 1),
    basemap: ['dark', 'osm'].includes(p.basemap) ? p.basemap : 'light',
    layer: LAYERS.includes(p.layer) ? p.layer : 'precip',
    overlays: Array.isArray(p.overlays) ? OVERLAYS.filter(o => p.overlays.includes(o)) : [],
    // Posizione del luogo cercato (il punto rosso): distinta dal centro, che cambia a ogni spostamento.
    mark: Array.isArray(p.mark) && p.mark.length === 2 && p.mark.every(Number.isFinite)
      ? [clamp(p.mark[0], -85, 85), clamp(p.mark[1], -180, 180)] : null,
    mode: typeof p.mode === 'string' && (p.mode === 'auto' || byId[p.mode]) ? p.mode : 'auto',
    span: Math.round(clamp(num(p.span, SPANS.at(-1)), SPANS[0], SPANS.at(-1))),
    step: STEPS.includes(p.step) ? p.step : 0,
    disabled: Array.isArray(p.disabled) ? p.disabled.filter(id => byId[id]) : [],
    // Riepilogo previsioni aperto (chiuso di default sui telefoni).
    notify: p.notify === true, // avvisi di pioggia (il permesso del browser si chiede solo al clic)
    recap: typeof p.recap === 'boolean' ? p.recap : !window.matchMedia('(max-width: 700px), (max-height: 500px)').matches,
  };
})();
const savePrefs = () => store.set(PREFS_KEY, prefs);

// Link condivisibile (vedi parseShareHash): dati non fidati, già limitati e validati.
const sharedTime = (() => {
  let h;
  try { h = parseShareHash(location.hash); } catch { return null; }
  if (h.ll) {
    [prefs.lat, prefs.lon] = h.ll;
    prefs.mark = h.mark || h.ll; // link senza luogo (📍 o vecchi link): il punto va sul centro
    prefs.place = h.place || '';
    prefs.overlays = h.overlays || []; // la vista condivisa, non le sovrapposizioni di chi apre
  }
  if (h.zoom != null) prefs.zoom = h.zoom;
  if (h.layer) prefs.layer = h.layer;
  return h.t ?? null;
})();
prefs.mark ||= [prefs.lat, prefs.lon];
window.addEventListener('hashchange', () => location.reload()); // link incollato in una scheda già aperta

// ------------------------------------------------------------------ mappa
const map = L.map('map', { zoomControl: true, worldCopyJump: true, minZoom: 2 })
  .setView([prefs.lat, prefs.lon], prefs.zoom);
map.createPane('radar').style.zIndex = 350;
map.createPane('labels').style.zIndex = 450;
map.getPane('labels').style.pointerEvents = 'none';

const ESRI = 'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/';
const esriAttr = 'Mappa © <a href="https://www.esri.com/">Esri</a>, HERE, Garmin, © OpenStreetMap';
const osmAttr = '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>';
let baseLayer, labelLayer;
function setBasemap(kind) {
  if (baseLayer) map.removeLayer(baseLayer);
  if (labelLayer) map.removeLayer(labelLayer);
  labelLayer = null;
  if (kind === 'osm') {
    baseLayer = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: osmAttr }).addTo(map);
  } else {
    const name = kind === 'dark' ? 'World_Dark_Gray' : 'World_Light_Gray';
    baseLayer = L.tileLayer(`${ESRI}${name}_Base/MapServer/tile/{z}/{y}/{x}`, { maxZoom: 19, maxNativeZoom: 16, attribution: esriAttr }).addTo(map);
    labelLayer = L.tileLayer(`${ESRI}${name}_Reference/MapServer/tile/{z}/{y}/{x}`, { maxZoom: 19, maxNativeZoom: 16, pane: 'labels' }).addTo(map);
  }
  document.body.classList.toggle('dark', kind === 'dark');
}
setBasemap(prefs.basemap);

const placeMarker = L.circleMarker(prefs.mark, {
  radius: 6, color: '#fff', weight: 2, fillColor: '#ef4444', fillOpacity: 1, pane: 'labels',
}).addTo(map);

// ------------------------------------------------------------------ gestione frame
// Mantiene alcuni layer pre-caricati (opacità 0) per animazioni fluide e
// mostra il nuovo frame solo quando le tile sono pronte, evitando sfarfallii.
class FrameManager {
  // Ogni layer in cache resta sulla mappa e scarica tile a ogni spostamento: da fermi se ne
  // tengono pochi (corrente, precedente, successivo), di più solo durante l'animazione.
  constructor(max = 3) { this.cache = new Map(); this.current = null; this.max = max; this.opacity = prefs.opacity; }
  setMax(n) { this.max = n; this._evict(); }
  _get(key, factory) {
    let e = this.cache.get(key);
    if (e) { this.cache.delete(key); this.cache.set(key, e); return e; }
    const layer = factory();
    if (!layer) return null;
    e = { key, layer, loaded: false, attrShown: true };
    layer.on('load', () => { e.loaded = true; });
    layer.setOpacity(0);
    layer.addTo(map);
    this._visible(e, false);
    this.cache.set(key, e);
    this._evict();
    return e;
  }
  _evict() {
    for (const [k, e] of this.cache) {
      if (this.cache.size <= this.max) break;
      if (e === this.current) continue;
      this._visible(e, true);
      map.removeLayer(e.layer);
      this.cache.delete(k);
    }
  }
  show(key, factory) {
    if (this.current?.key === key) return;
    const e = this._get(key, factory);
    if (!e) return this.hide();
    const hadVisible = this.current && this.cache.has(this.current.key);
    this.current = e;
    const reveal = () => {
      if (this.current !== e) return;
      for (const o of this.cache.values()) this._visible(o, o === e);
    };
    if (e.loaded || !hadVisible) reveal();
    else { e.layer.once('load', reveal); setTimeout(reveal, 2500); }
  }
  // I layer pre-caricati restano sulla mappa invisibili: l'attribuzione segue la visibilità.
  _visible(o, on) {
    o.layer.setOpacity(on ? this.opacity : 0);
    const attr = o.layer.getAttribution?.();
    if (!attr || o.attrShown === on) return;
    if (on) map.attributionControl.addAttribution(attr); else map.attributionControl.removeAttribution(attr);
    o.attrShown = on;
  }
  preload(key, factory) { if (!this.cache.has(key)) this._get(key, factory); }
  hide() { this.current = null; for (const o of this.cache.values()) this._visible(o, false); }
  setOpacity(o) { this.opacity = o; if (this.current) this.current.layer.setOpacity(o); }
}
const frames = new FrameManager();

// ------------------------------------------------------------------ griglia modello (Open-Meteo)
const PRECIP_STOPS = [
  [0.1, [155, 225, 255, 120]], [0.5, [67, 176, 255, 170]], [1, [26, 115, 232, 200]],
  [2, [34, 197, 94, 210]], [5, [250, 204, 21, 220]], [10, [249, 115, 22, 230]],
  [20, [239, 68, 68, 235]], [50, [162, 28, 175, 240]],
];
// Vento in km/h (rampa continua), indice UV con la scala colori OMS.
const WIND_STOPS = [
  [0, [98, 113, 183, 150]], [10, [57, 154, 192, 160]], [20, [77, 186, 129, 170]], [30, [180, 200, 70, 175]],
  [40, [235, 180, 60, 185]], [55, [225, 110, 60, 195]], [70, [200, 60, 90, 205]], [90, [150, 50, 160, 215]],
];
const UV_STOPS = [
  [0.5, [41, 149, 0, 150]], [3, [247, 228, 0, 180]], [6, [248, 89, 0, 200]], [8, [216, 0, 29, 215]], [11, [107, 73, 200, 225]],
];
// Temperatura a 2 m in °C (rampa continua).
const TEMP_STOPS = [
  [-20, [91, 33, 182, 185]], [-10, [59, 76, 192, 180]], [0, [70, 150, 220, 170]], [5, [90, 190, 210, 165]],
  [10, [100, 195, 130, 165]], [15, [180, 215, 90, 170]], [20, [250, 210, 70, 175]], [25, [248, 150, 50, 185]],
  [30, [230, 80, 50, 195]], [35, [190, 30, 50, 205]], [40, [120, 10, 40, 215]],
];
const stepColor = stops => v => {
  if (!(v >= stops[0][0])) return [0, 0, 0, 0];
  for (let i = stops.length - 1; i >= 0; i--) if (v >= stops[i][0]) return stops[i][1];
  return stops[0][1];
};
const precipColor = stepColor(PRECIP_STOPS);
// Interpolazione lineare tra i colori delle soglie.
const rampColor = stops => v => {
  if (!Number.isFinite(v)) return [0, 0, 0, 0];
  if (v <= stops[0][0]) return stops[0][1];
  for (let i = 1; i < stops.length; i++) {
    if (v <= stops[i][0]) {
      const [a, ca] = stops[i - 1], [b, cb] = stops[i], f = (v - a) / (b - a);
      return ca.map((x, k) => Math.round(x + (cb[k] - x) * f));
    }
  }
  return stops[stops.length - 1][1];
};

// Variabili del modello visualizzabili. offset: indice orario del valore riferito a [ft, ft+1h]
// (precipitazione Open-Meteo a T = somma dell'ora precedente; vento e UV sono istantanei).
const VARS = {
  precip: { params: ['precipitation'], offset: 1, stops: PRECIP_STOPS, color: precipColor, min: 0.05,
    bar: v => Math.min(1, Math.sqrt(v / 10)), legend: 'Modello · pioggia mm/h', barLabel: 'pioggia al centro (modello)' },
  wind: { params: ['wind_speed_10m', 'wind_direction_10m'], offset: 0, stops: WIND_STOPS, color: rampColor(WIND_STOPS), min: 0,
    bar: v => Math.min(1, Math.sqrt(v / 60)), legend: 'Modello · vento a 10 m, km/h', barLabel: 'vento al centro (modello)' },
  uv: { params: ['uv_index'], offset: 0, stops: UV_STOPS, color: stepColor(UV_STOPS), min: 0.05,
    bar: v => Math.min(1, v / 11), legend: 'Modello · indice UV', barLabel: 'indice UV al centro (modello)' },
  temp: { params: ['temperature_2m'], offset: 0, stops: TEMP_STOPS, color: rampColor(TEMP_STOPS), min: -Infinity,
    bar: v => clamp((v + 20) / 60, 0.02, 1), legend: 'Modello · temperatura a 2 m, °C', barLabel: 'temperatura al centro (modello)' },
};

// La griglia è regolare in proiezione Mercatore (come la mappa), così l'immagine
// sovrapposta non si deforma e resta allineata anche a zoom bassi.
const MAX_LAT = 84;
const mercY = lat => Math.log(Math.tan(Math.PI / 4 + clamp(lat, -89, 89) * Math.PI / 360));
const latOfY = y => (2 * Math.atan(Math.exp(y)) - Math.PI / 2) * 180 / Math.PI;
const mod360 = x => ((x % 360) + 360) % 360;
// Posizione frazionaria tra i centri delle celle (NaN fuori dalla griglia).
function rowPos(d, lat) {
  const f = (d.yN - mercY(lat)) / (d.yN - d.yS) * d.ny;
  return f < 0 || f > d.ny ? NaN : clamp(f - 0.5, 0, d.ny - 1);
}
function colPos(d, lon) {
  const f = mod360(lon - d.w) / (d.e - d.w) * d.nx;
  if (d.wrap) return f - 0.5; // griglia su tutto il globo: le colonne si richiudono
  return f > d.nx ? NaN : clamp(f - 0.5, 0, d.nx - 1);
}
function bilinear(d, a, r, c) {
  const r0 = Math.floor(r), r1 = Math.min(r0 + 1, d.ny - 1), fy = r - r0;
  let c0 = Math.floor(c), c1 = c0 + 1;
  const fx = c - c0;
  if (d.wrap) { c0 = (c0 + d.nx) % d.nx; c1 %= d.nx; } else c1 = Math.min(c1, d.nx - 1);
  const o0 = r0 * d.nx, o1 = r1 * d.nx;
  return (a[o0 + c0] * (1 - fx) + a[o0 + c1] * fx) * (1 - fy) + (a[o1 + c0] * (1 - fx) + a[o1 + c1] * fx) * fy;
}

const COMPASS = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSO', 'SO', 'OSO', 'O', 'ONO', 'NO', 'NNO'];
const compass = deg => COMPASS[Math.round((((deg % 360) + 360) % 360) / 22.5) % 16];

function uvCategory(v) {
  if (v < 3) return { label: 'basso', advice: 'Nessuna protezione necessaria.' };
  if (v < 6) return { label: 'moderato', advice: 'Protezione consigliata: crema solare, cappello e occhiali; ombra nelle ore centrali.' };
  if (v < 8) return { label: 'alto', advice: 'Protezione necessaria: crema SPF 30+, cappello, occhiali; riduci l\'esposizione tra le 11 e le 16.' };
  if (v < 11) return { label: 'molto alto', advice: 'Protezione indispensabile: evita il sole nelle ore centrali, crema SPF 50+.' };
  return { label: 'estremo', advice: 'Evita l\'esposizione: la pelle non protetta si scotta in pochi minuti.' };
}

// Frecce del vento (direzione verso cui soffia) al centro di ogni cella della griglia.
function drawWindArrows(ctx, d, idx, cell, ox = 0) {
  const sp = gridSlice(d, 'wind_speed_10m', idx), dir = gridSlice(d, 'wind_direction_10m', idx);
  const k = cell / 24, white = new Path2D(), dark = new Path2D();
  for (let r = 0; r < d.ny; r++) for (let c = 0; c < d.nx; c++) {
    const i = r * d.nx + c, s = sp[i], a = dir[i];
    if (!Number.isFinite(s) || !Number.isFinite(a) || s < 1) continue;
    const b = (a + 180) * Math.PI / 180, dx = Math.sin(b), dy = -Math.cos(b);
    const len = (4 + Math.min(1, s / 60) * 6) * k, cx = ox + (c + 0.5) * cell, cy = (r + 0.5) * cell;
    const hx = cx + dx * len, hy = cy + dy * len;
    for (const path of [white, dark]) {
      path.moveTo(cx - dx * len, cy - dy * len); path.lineTo(hx, hy);
      for (const rot of [0.5, -0.5]) {
        const bx = -dx * Math.cos(rot) + dy * Math.sin(rot), by = -dx * Math.sin(rot) - dy * Math.cos(rot);
        path.moveTo(hx, hy); path.lineTo(hx + bx * 4 * k, hy + by * 4 * k);
      }
    }
  }
  ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  ctx.strokeStyle = 'rgba(255,255,255,0.8)'; ctx.lineWidth = 3 * k; ctx.stroke(white);
  ctx.strokeStyle = 'rgba(15,23,42,0.9)'; ctx.lineWidth = 1.4 * k; ctx.stroke(dark);
}

// Valori di una variabile per un'ora su tutta la griglia (calcolati una volta e riusati).
function gridSlice(d, param, idx) {
  const key = param + ':' + idx;
  let a = d.slices.get(key);
  if (!a) {
    const src = d.values[param], n = d.nx * d.ny;
    a = new Float32Array(n);
    for (let i = 0; i < n; i++) { const v = src[i][idx]; a[i] = Number.isFinite(v) ? v : NaN; }
    d.slices.set(key, a);
  }
  return a;
}

// Open-Meteo conta ogni punto della griglia come una chiamata (limite gratuito: 600/min,
// 5000/ora, 10000/giorno). Per restare nei limiti: una sola richiesta con tutte le
// variabili, area e intervallo ampi, cache delle ultime griglie e pausa dopo un 429.
const GRID_POINTS = 96;
const GRID_PARAMS = [...new Set(Object.values(VARS).flatMap(v => v.params))];
const omLimit = {
  until: 0, backoff: 60e3,
  check() {
    const wait = this.until - Date.now();
    if (wait <= 0) return;
    const e = new Error(`Troppe richieste a Open-Meteo: nuovo tentativo tra ${Math.ceil(wait / 1000)} s`);
    e.rateLimited = true;
    throw e;
  },
  hit() {
    if (this.until > Date.now()) return; // già in pausa (altra richiesta concorrente)
    this.until = Date.now() + this.backoff;
    setTimeout(() => { scheduleUpdate(); schedulePointFetch(); }, this.backoff + 500);
    this.backoff = Math.min(this.backoff * 2, 10 * MIN);
  },
  ok() { this.backoff = 60e3; },
};
async function omFetch(url, opts) {
  omLimit.check();
  try {
    const res = await safeFetch(url, opts);
    omLimit.ok();
    return res;
  } catch (e) {
    if (e.status === 429) { omLimit.hit(); omLimit.check(); }
    throw e;
  }
}

class ModelGrid {
  constructor() { this.data = null; this.cache = []; this.pending = null; this.renders = new Map(); this.seq = 0; }
  // Una griglia va bene se copre la vista, l'ora richiesta e non è troppo grossolana per lo zoom.
  // Le latitudini oltre ±MAX_LAT (visibili a zoom bassi) non sono mai coperte: si ignorano,
  // altrimenti ogni aggiornamento richiederebbe una nuova griglia.
  _fits(d, b, z, t) {
    if (!d || z - d.zoom > 2 || t < d.t0 || t + d.dt > d.t0 + (d.len - 1) * d.dt) return false;
    if (Math.max(-MAX_LAT, b.getSouth()) < d.s || Math.min(MAX_LAT, b.getNorth()) > d.n) return false;
    if (d.wrap) return true;
    const width = b.getEast() - b.getWest();
    return mod360(b.getWest() - d.w) + width <= d.e - d.w;
  }
  _find(b, z, t) {
    const d = this.cache.find(g => this._fits(g, b, z, t));
    if (d) this.data = d;
    return d;
  }
  async ensure(t, stale = () => false) {
    const b = map.getBounds(), z = map.getZoom();
    if (this._find(b, z, t)) return this.data;
    while (this.pending) {
      await this.pending.catch(() => {});
      if (this._find(b, z, t)) return this.data;
    }
    if (stale()) throw new Error('superato'); // la vista è già cambiata: non sprecare una richiesta
    this.pending = this._fetch(b.pad(0.5), z, t);
    try { return await this.pending; } finally { this.pending = null; }
  }
  async _fetch(pb, z, t) {
    const s = Math.max(-MAX_LAT, pb.getSouth()), n = Math.min(MAX_LAT, pb.getNorth());
    let w = pb.getWest(), e = pb.getEast();
    const wrap = e - w >= 300; // vista quasi globale: si prende tutto il globo
    if (wrap) { w = -180; e = 180; }
    const yN = mercY(n), yS = mercY(s);
    const aspect = clamp((e - w) * Math.PI / 180 / (yN - yS), 0.4, 3);
    const ny = clamp(Math.round(Math.sqrt(GRID_POINTS / aspect)), 4, 14), nx = clamp(Math.floor(GRID_POINTS / ny), 4, 18);
    const lats = [], lons = [];
    for (let r = 0; r < ny; r++) for (let c = 0; c < nx; c++) {
      lats.push(latOfY(yN - (r + 0.5) * (yN - yS) / ny).toFixed(3));
      lons.push((mod360(w + (c + 0.5) * (e - w) / nx + 180) - 180).toFixed(3));
    }
    // Dati ogni 15 min dove esistono (archivio delle previsioni, dal 2021), altrimenti orari (ERA5).
    // A 15 min la finestra è ±1 g (copre sempre il giorno locale del riepilogo) per non quadruplicare i dati.
    const q15 = omEndpoint(floorTo(t, 60) - DAY).kind !== 'era5', block = q15 ? 'minutely_15' : 'hourly';
    const h0 = Math.max(OM_START, floorTo(t, 60) - (q15 ? DAY : 2 * DAY)), h1 = Math.min(omEnd(), floorTo(t, 60) + (q15 ? DAY : 4 * DAY));
    const hh = x => isoZ(x).slice(0, 16), ep = omEndpoint(h0), rng = q15 ? 'minutely_15' : 'hour';
    const url = `${ep.url}?latitude=${lats.join(',')}&longitude=${lons.join(',')}` +
      `&${block}=${GRID_PARAMS.join(',')}&timezone=GMT${ep.models ? '&models=best_match' : ''}&start_${rng}=${hh(h0)}&end_${rng}=${hh(h1)}`;
    const { body } = await omFetch(url, { timeout: 25000 });
    const arr = Array.isArray(body) ? body : [body];
    if (arr.length !== nx * ny) throw new Error('Griglia incompleta');
    const times = arr[0]?.[block]?.time;
    if (!Array.isArray(times) || !times.length) throw new Error('Griglia senza dati');
    const t0 = Date.parse(times[0] + 'Z');
    const values = {};
    for (const p of GRID_PARAMS) values[p] = arr.map(pt => pt[block]?.[p] || []);
    // La pioggia a 15 min è in mm per quarto d'ora: ×4 per restare in mm/h come la scala colori.
    if (q15) values.precipitation = values.precipitation.map(a => a.map(v => (v == null ? v : v * 4)));
    const dt = q15 ? 15 * MIN : HOUR;
    this.data = { id: ++this.seq, s, n, w, e, yN, yS, wrap, zoom: z, nx, ny, t0, dt, len: times.length, values, slices: new Map() };
    this.cache = [this.data, ...this.cache].slice(0, 4);
    return this.data;
  }
  // Valore della variabile corrente per l'ora [ft, ft+1h].
  render(ft) {
    const d = this.data, v = prefs.layer, cfg = VARS[v];
    const idx = Math.round((ft - d.t0) / d.dt) + cfg.offset;
    if (idx < 0 || idx >= d.len) return null;
    const arrows = v === 'wind' && !fieldAnims.wind.enabled; // frecce statiche solo con "riduci movimento"
    // _fits accetta la griglia su qualsiasi copia del mondo: l'immagine va spostata su quella visibile.
    const k = d.wrap ? 0 : Math.round((map.getCenter().lng - (d.w + d.e) / 2) / 360) * 360;
    const key = `om:${d.id}:${v}:${idx}:${arrows ? 'a' : ''}:${k}`;
    if (this.renders.has(key)) return this.renders.get(key);
    const main = gridSlice(d, cfg.params[0], idx);
    // Griglia globale: tre copie affiancate, così la mappa resta coperta anche oltre ±180°.
    const copies = d.wrap ? 3 : 1, sw = d.nx * copies;
    const small = document.createElement('canvas');
    small.width = sw; small.height = d.ny;
    const sctx = small.getContext('2d');
    const img = sctx.createImageData(sw, d.ny);
    for (let r = 0; r < d.ny; r++) for (let c = 0; c < d.nx; c++) {
      const col = cfg.color(main[r * d.nx + c]);
      for (let k = 0; k < copies; k++) img.data.set(col, (r * sw + k * d.nx + c) * 4);
    }
    sctx.putImageData(img, 0, 0);
    const cell = arrows ? 64 : 24; // più risoluzione per frecce nitide
    const big = document.createElement('canvas');
    big.width = sw * cell; big.height = d.ny * cell;
    const bctx = big.getContext('2d');
    bctx.imageSmoothingEnabled = true; bctx.imageSmoothingQuality = 'high';
    bctx.drawImage(small, 0, 0, big.width, big.height);
    if (arrows) for (let k = 0; k < copies; k++) drawWindArrows(bctx, d, idx, cell, k * d.nx * cell);
    const off = d.wrap ? 360 : 0;
    const out = { key, idx, url: big.toDataURL('image/png'), bounds: L.latLngBounds([d.s, d.w - off + k], [d.n, d.e + off + k]) };
    // Ogni immagine è un PNG in data URL di qualche centinaio di KB: se ne tengono poche (le più vecchie escono).
    if (this.renders.size >= 40) this.renders.delete(this.renders.keys().next().value);
    this.renders.set(key, out);
    return out;
  }
  valueAt(lat, lon, ft) {
    const d = this.data;
    if (!d) return null;
    const r = rowPos(d, lat), c = colPos(d, lon);
    const idx = Math.round((ft - d.t0) / d.dt) + VARS[prefs.layer].offset;
    if (!Number.isFinite(r) || !Number.isFinite(c) || idx < 0 || idx >= d.len) return null;
    const v = bilinear(d, gridSlice(d, VARS[prefs.layer].params[0], idx), r, c);
    return Number.isFinite(v) ? v : null;
  }
}
const modelGrid = new ModelGrid();

// ------------------------------------------------------------------ vento, UV e temperatura sopra la mappa
// Vento: particelle trasportate dal campo del modello, con scie che sfumano.
// UV: bagliori che compaiono, salgono piano e svaniscono; densità e dimensione
// crescono con l'indice UV (nessuno di notte).
// Temperatura: valori in °C su una maglia fissa rispetto alla mappa (nessuna animazione).
// Il campo (vento: u, v in km/h; UV e temperatura: valore) è interpolato bilinearmente dalla
// griglia su una maglia di pixel dello schermo, ricostruita a ogni spostamento o cambio d'ora.
const FIELD_STEP = 8;    // px tra i nodi della maglia
// Velocità visiva (px per frame a 60 Hz) non lineare: anche il vento debole scorre
// in modo percepibile (5 km/h ≈ 35 px/s, 20 km/h ≈ 85 px/s, 100 km/h ≈ 220 px/s).
const windPx = kmh => 0.22 * Math.pow(kmh, 0.62);
const FIELD_LAYERS = new Set(OVERLAYS);
const TEMP_LABEL = { dx: 96, dy: 64 }; // passo delle etichette di temperatura (px)
function glowSprite() {
  const c = document.createElement('canvas');
  c.width = c.height = 32;
  const g = c.getContext('2d'), grad = g.createRadialGradient(16, 16, 0, 16, 16, 16);
  grad.addColorStop(0, 'rgba(255,255,245,1)');
  grad.addColorStop(0.25, 'rgba(255,240,180,0.7)');
  grad.addColorStop(1, 'rgba(255,220,120,0)');
  g.fillStyle = grad; g.fillRect(0, 0, 32, 32);
  return c;
}
class FieldAnimation {
  constructor() {
    this.canvas = el('canvas', { class: 'field-canvas', 'aria-hidden': 'true' });
    this.canvas.hidden = true;
    map.getContainer().append(this.canvas);
    this.ctx = this.canvas.getContext('2d');
    this.src = null; this.field = null; this.particles = []; this.raf = 0; this.moving = false;
    this.au = 0; this.av = 0; // ultimo valore letto da _at (evita un'allocazione per particella)
    this.reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
    this.buckets = [[], [], [], []];
    this.sprite = glowSprite();
    map.on('movestart zoomstart', () => { this.moving = true; this._pause(); });
    map.on('moveend', () => { this.moving = false; this._rebuild(); });
    map.on('resize', () => this._rebuild());
  }
  get enabled() { return !this.reduced.matches; }
  setOpacity(o) { this.canvas.style.opacity = String(0.4 + 0.6 * o); }
  setSource(d, idx, mode) {
    if (mode !== 'temp' && !this.enabled) return this.stop(); // le etichette non si muovono: restano
    if (this.src?.d === d && this.src.idx === idx && this.src.mode === mode) return;
    const n = d.nx * d.ny, u = new Float32Array(n), v = new Float32Array(n);
    if (mode === 'wind') {
      // u, v per cella: componenti verso cui soffia (x = est, y = sud sullo schermo).
      const sp = gridSlice(d, 'wind_speed_10m', idx), dir = gridSlice(d, 'wind_direction_10m', idx);
      for (let i = 0; i < n; i++) {
        const b = (dir[i] + 180) * Math.PI / 180; // NaN si propaga
        u[i] = sp[i] * Math.sin(b); v[i] = -sp[i] * Math.cos(b);
      }
    } else u.set(gridSlice(d, mode === 'uv' ? 'uv_index' : 'temperature_2m', idx));
    if (this.src && this.src.mode !== mode) this._pause();
    this.src = { d, idx, mode, u, v };
    this._rebuild();
  }
  stop() {
    if (!this.src) return;
    this.src = null; this.field = null;
    this._pause();
  }
  _pause() {
    cancelAnimationFrame(this.raf); this.raf = 0; this.last = 0;
    this.ctx.setTransform(1, 0, 0, 1, 0, 0);
    this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    this.canvas.hidden = true;
    this.particles = [];
  }
  _rebuild() {
    if (!this.src || this.moving) return;
    const size = map.getSize(), mode = this.src.mode;
    if (!size.x || !size.y) return;
    // Le scie non hanno bisogno della piena risoluzione retina: meno pixel da sfumare a ogni frame.
    const dpr = Math.min(mode === 'temp' ? 2 : 1.5, window.devicePixelRatio || 1);
    this.w = size.x; this.h = size.y; this.dpr = dpr;
    const cw = Math.round(size.x * dpr), ch = Math.round(size.y * dpr);
    if (this.canvas.width !== cw || this.canvas.height !== ch) { this.canvas.width = cw; this.canvas.height = ch; }
    // In Mercatore la latitudine dipende solo da y e la longitudine solo da x:
    // basta proiettare una riga e una colonna invece di ogni nodo.
    const { d, u, v } = this.src;
    const cols = Math.ceil(size.x / FIELD_STEP) + 1, rows = Math.ceil(size.y / FIELD_STEP) + 1;
    const rp = new Float64Array(rows), cp = new Float64Array(cols);
    for (let y = 0; y < rows; y++) rp[y] = rowPos(d, map.containerPointToLatLng([0, y * FIELD_STEP]).lat);
    for (let x = 0; x < cols; x++) cp[x] = colPos(d, map.containerPointToLatLng([x * FIELD_STEP, 0]).lng);
    const fu = new Float32Array(cols * rows), fv = new Float32Array(cols * rows);
    for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) {
      const i = y * cols + x;
      if (Number.isNaN(rp[y]) || Number.isNaN(cp[x])) { fu[i] = fv[i] = NaN; continue; }
      fu[i] = bilinear(d, u, rp[y], cp[x]); fv[i] = bilinear(d, v, rp[y], cp[x]);
    }
    this.field = { cols, rows, fu, fv };
    this.canvas.hidden = false;
    if (mode === 'temp') { cancelAnimationFrame(this.raf); this.raf = 0; this.particles = []; return this._drawLabels(); }
    const uv = mode === 'uv';
    const target = Math.round(clamp(size.x * size.y / (uv ? 900 : 450), uv ? 120 : 200, uv ? 1500 : 3500));
    if (this.particles.length > target) this.particles.length = target;
    while (this.particles.length < target) this.particles.push(this._spawn({}, true));
    if (!this.raf) this.raf = requestAnimationFrame(this._tick);
  }
  // Etichette ancorate alla mappa (maglia in pixel assoluti, sfalsata a righe alterne):
  // durante lo spostamento restano sugli stessi luoghi.
  _drawLabels() {
    const ctx = this.ctx, { w, h } = this, { dx, dy } = TEMP_LABEL;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    ctx.font = '600 13px system-ui, sans-serif';
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.lineJoin = 'round';
    ctx.lineWidth = 3; ctx.strokeStyle = 'rgba(15,23,42,0.75)'; ctx.fillStyle = '#fff';
    const o = map.containerPointToLayerPoint([0, 0]).add(map.getPixelOrigin());
    for (let gy = Math.ceil(o.y / dy); gy * dy - o.y < h; gy++) {
      const y = gy * dy - o.y, shift = (gy & 1) * dx / 2;
      for (let gx = Math.ceil((o.x - shift) / dx); gx * dx + shift - o.x < w; gx++) {
        const x = gx * dx + shift - o.x;
        if (Math.abs(x - w / 2) < 24 && Math.abs(y - h / 2) < 16) continue; // lascia libero il mirino
        if (!this._at(x, y)) continue;
        const txt = `${Math.round(this.au)}°`;
        ctx.strokeText(txt, x, y); ctx.fillText(txt, x, y);
      }
    }
  }
  _spawn(p, initial = false) {
    p.x = Math.random() * this.w; p.y = Math.random() * this.h;
    if (this.src?.mode === 'uv') {
      // Accettazione proporzionale all'indice UV: più bagliori dove il sole è più forte.
      for (let k = 0; k < 4; k++) {
        if (this.field && this._at(p.x, p.y) && this.au >= 0.5 && Math.random() * 9 < this.au) break;
        p.x = Math.random() * this.w; p.y = Math.random() * this.h;
      }
      p.max = 70 + Math.random() * 90; p.ph = Math.random() * 100;
    } else p.max = 90 + Math.random() * 110;
    p.age = initial ? Math.random() * p.max : 0;
    return p;
  }
  // Campo in un punto dello schermo: risultato in this.au / this.av.
  _at(x, y) {
    const f = this.field, gx = x / FIELD_STEP, gy = y / FIELD_STEP;
    const x0 = Math.floor(gx), y0 = Math.floor(gy);
    if (x0 < 0 || y0 < 0 || x0 >= f.cols - 1 || y0 >= f.rows - 1) return false;
    const fx = gx - x0, fy = gy - y0, i = y0 * f.cols + x0, j = i + f.cols;
    const a = f.fu, b = f.fv;
    const u = (a[i] * (1 - fx) + a[i + 1] * fx) * (1 - fy) + (a[j] * (1 - fx) + a[j + 1] * fx) * fy;
    const v = (b[i] * (1 - fx) + b[i + 1] * fx) * (1 - fy) + (b[j] * (1 - fx) + b[j + 1] * fx) * fy;
    this.au = u; this.av = v;
    return u === u && v === v; // falso se NaN
  }
  _tick = () => {
    this.raf = requestAnimationFrame(this._tick);
    if (!this.field) return;
    // Passo normalizzato a 60 Hz: stessa velocità su schermi a frequenza diversa.
    const now = performance.now(), dt = this.last ? clamp((now - this.last) / (1000 / 60), 0.25, 3) : 1;
    this.last = now;
    const ctx = this.ctx, { w, h } = this;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    if (this.src.mode === 'uv') return this._tickUV(ctx, w, h, dt);
    // Sfuma le scie esistenti mantenendo la trasparenza del canvas.
    ctx.globalCompositeOperation = 'destination-in';
    ctx.fillStyle = `rgba(0,0,0,${Math.pow(0.955, dt)})`;
    ctx.fillRect(0, 0, w, h);
    ctx.globalCompositeOperation = 'source-over';
    const B = this.buckets;
    for (const b of B) b.length = 0;
    for (const p of this.particles) {
      if ((p.age += dt) >= p.max || !this._at(p.x, p.y)) { this._spawn(p); continue; }
      const vu = this.au, vv = this.av, s = Math.hypot(vu, vv), k = s > 0 ? windPx(s) / s * dt : 0;
      const nx = p.x + vu * k, ny = p.y + vv * k;
      B[s < 10 ? 0 : s < 25 ? 1 : s < 45 ? 2 : 3].push(p.x, p.y, nx, ny);
      p.x = nx; p.y = ny;
    }
    ctx.lineCap = 'round';
    ctx.lineWidth = 1.5;
    const alpha = [0.45, 0.65, 0.85, 1];
    for (let k = 0; k < B.length; k++) {
      const seg = B[k];
      if (!seg.length) continue;
      ctx.strokeStyle = `rgba(255,255,255,${alpha[k]})`;
      ctx.beginPath();
      for (let i = 0; i < seg.length; i += 4) { ctx.moveTo(seg[i], seg[i + 1]); ctx.lineTo(seg[i + 2], seg[i + 3]); }
      ctx.stroke();
    }
  };
  _tickUV(ctx, w, h, dt) {
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
    ctx.clearRect(0, 0, w, h);
    ctx.globalCompositeOperation = 'lighter';
    for (const p of this.particles) {
      if ((p.age += dt) >= p.max || !this._at(p.x, p.y) || this.au < 0.5) { this._spawn(p); continue; }
      const uv = this.au;
      p.y -= 0.12 * dt; p.x += Math.sin((p.age + p.ph) / 25) * 0.12 * dt;
      const a = Math.sin(Math.PI * p.age / p.max) * Math.min(1, 0.3 + uv / 10);
      const r = 3 + Math.min(1, uv / 11) * 5;
      ctx.globalAlpha = a * 0.85;
      ctx.drawImage(this.sprite, p.x - r, p.y - r, 2 * r, 2 * r);
    }
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
  }
}
// Un canvas per dato, così vento, UV e temperature possono stare insieme (le etichette sopra a tutto).
const fieldAnims = Object.fromEntries(OVERLAYS.map(m => [m, new FieldAnimation()]));
const setFieldOpacity = o => Object.values(fieldAnims).forEach(a => a.setOpacity(o));
setFieldOpacity(prefs.opacity);

// Campi sopra la mappa: il dato scelto (se è vento, UV o temperatura) più le sovrapposizioni attive.
// shortcut: con "riduci movimento" vento e UV sovrapposti non si vedono (sono animazioni), le frecce restano solo per il dato scelto.
async function updateFields(token) {
  const modes = new Set(prefs.overlays);
  if (FIELD_LAYERS.has(prefs.layer)) modes.add(prefs.layer);
  const f = byId.openmeteo.frameAt(state.t);
  if (modes.size && f) {
    try { await modelGrid.ensure(f.time, () => token !== updateToken); } catch { modes.clear(); }
    if (token !== updateToken) return;
  }
  const d = modelGrid.data, idx = d && f ? Math.round((f.time - d.t0) / d.dt) : -1; // vento, UV e temperatura sono istantanei
  for (const [mode, a] of Object.entries(fieldAnims)) {
    if (modes.has(mode) && idx >= 0 && idx < d.len) a.setSource(d, idx, mode); else a.stop();
  }
}

const modelLegend = L.control({ position: 'bottomleft' });
let legendVar = null;
modelLegend.onAdd = () => {
  const cfg = VARS[legendVar];
  const box = el('div', { class: 'legend' }, el('div', { class: 'muted small', text: cfg.legend }));
  for (const [v, c] of cfg.stops) {
    const sw = el('i');
    sw.style.background = `rgba(${c[0]},${c[1]},${c[2]},${c[3] / 255})`;
    box.append(el('span', {}, sw, String(v)));
  }
  return box;
};
// Su schermi piccoli la legenda va in alto a destra, lontano dall'attribuzione.
const compactMQ = window.matchMedia('(max-width: 700px), (max-height: 500px)');
const legendPos = () => (compactMQ.matches ? 'topright' : 'bottomleft');
compactMQ.addEventListener('change', () => modelLegend.setPosition(legendPos()));
function showModelLegend(on) {
  const v = on ? prefs.layer : null;
  if (v === legendVar) return;
  modelLegend.setPosition(legendPos());
  if (legendVar) modelLegend.remove();
  legendVar = v;
  if (v) modelLegend.addTo(map);
}

// ------------------------------------------------------------------ stato
const rating = new Rating(SOURCES);
const disabled = new Set(prefs.disabled);
const state = {
  now: floorTo(Date.now(), SLIDER_STEP), // adesso, aggiornato ogni minuto
  center: floorTo(Date.now(), SLIDER_STEP), // centro della timeline (± prefs.span)
  follow: true, // la timeline segue l'ora attuale
  t: Date.now(),
  live: true,
  playing: false,
  loop: null,
  pick: null,
  cands: [],
};
const coverage = new Map(); // "id|lat|lon" → true/false/null

const wrapLon = lon => ((lon % 360) + 540) % 360 - 180; // lo zoom e la tastiera non riportano il centro in ±180
const coverageKey = (src, lat, lon) => `${src.id}|${Math.round(lat * 2) / 2}|${Math.round(wrapLon(lon) * 2) / 2}`;
function coverageOf(src, lat, lon) {
  lon = wrapLon(lon);
  if (!src.covers(lat, lon)) return false;
  if (!src.coverage) return true;
  const key = coverageKey(src, lat, lon);
  if (coverage.has(key)) return coverage.get(key);
  coverage.set(key, null);
  src.coverage(lat, lon).then(v => {
    if (v === null) setTimeout(() => coverage.delete(key), 30e3); // verifica fallita: si riprova
    else coverage.set(key, v);
    scheduleUpdate();
  });
  return null;
}

function candidatesAt(t, lat, lon) {
  const out = [];
  for (const s of SOURCES) {
    if (disabled.has(s.id)) continue;
    const cov = coverageOf(s, lat, lon);
    if (cov === false) continue;
    const f = s.frameAt(t);
    if (!f) continue;
    const eff = rating.score(s.id) * s.qualityAt(t, f) * (cov === null ? 0.9 : 1);
    out.push({ s, f, eff });
  }
  return out.sort((a, b) => b.eff - a.eff);
}

function frameKindLabel(src, f) {
  if (src.kind === 'model') {
    if (f.time + HOUR > Date.now()) return 'previsione del modello';
    return omEndpoint(f.time).kind === 'era5' ? 'rianalisi ERA5' : 'analisi del modello';
  }
  if (f.nowcast) return 'nowcast (estrapolazione radar)';
  return 'osservato';
}

// ------------------------------------------------------------------ aggiornamento vista
let updateToken = 0;
let updateQueued = false;
function scheduleUpdate() {
  if (updateQueued) return;
  updateQueued = true;
  requestAnimationFrame(() => { updateQueued = false; update(); });
}

let hashTimer = null;
function writeHash(now = false) {
  clearTimeout(hashTimer);
  const write = () => {
    const c = map.getCenter();
    // 3 decimali ≈ 100 m: basta per la vista e non rivela un indirizzo preciso.
    const q = new URLSearchParams({ ll: `${c.lat.toFixed(3)},${wrapLon(c.lng).toFixed(3)}`, z: map.getZoom(), l: prefs.layer });
    if (prefs.place && prefs.place !== MY_POS) { q.set('m', prefs.mark.map(v => v.toFixed(3)).join(',')); q.set('p', prefs.place); }
    if (prefs.overlays.length) q.set('o', prefs.overlays.join(','));
    if (!state.live) q.set('t', String(Math.round(state.t / MIN)));
    try { history.replaceState(null, '', '#' + q); } catch { /* il browser limita la frequenza */ }
  };
  if (now) write(); else hashTimer = setTimeout(write, 500);
}

async function update() {
  const token = ++updateToken;
  writeHash();
  const c = map.getCenter();
  // Vento e UV esistono solo come dato di modello.
  const cands = prefs.layer === 'precip' ? candidatesAt(state.t, c.lat, c.lng) : [];
  state.cands = cands;
  let pick = null;
  if (prefs.layer !== 'precip') {
    const s = byId.openmeteo, f = s.frameAt(state.t);
    pick = f ? { s, f, eff: rating.score(s.id) * s.qualityAt(state.t, f) } : null;
  } else if (prefs.mode === 'auto') pick = cands[0] || null;
  else {
    const s = byId[prefs.mode];
    const f = s.frameAt(state.t);
    pick = f ? { s, f, eff: rating.score(s.id) * s.qualityAt(state.t, f) } : null;
  }
  state.pick = pick;
  showModelLegend(pick?.s.id === 'openmeteo');
  renderTimeLabel();
  renderSourceInfo();
  drawTimeline();
  updateFields(token);

  if (!pick) { frames.hide(); setMapNote('Nessuna fonte con dati per questo istante e luogo.'); return; }
  if (pick.s.id === 'openmeteo') {
    setMapNote('Carico la griglia del modello…');
    try {
      await modelGrid.ensure(pick.f.time, () => token !== updateToken);
    } catch (e) {
      if (token === updateToken) { frames.hide(); setMapNote(e.rateLimited ? e.message : 'Errore modello: ' + e.message); }
      return;
    }
    if (token !== updateToken) return;
    const r = modelGrid.render(pick.f.time);
    if (!r) { frames.hide(); setMapNote('Ora fuori dalla griglia del modello.'); return; }
    frames.show(r.key, () => L.imageOverlay(r.url, r.bounds, {
      pane: 'radar', interactive: false, attribution: pick.s.attribution, className: 'model-overlay',
    }));
    setMapNote(prefs.layer === 'uv' && pick.f.time < OM_HIST_START ? `Indice UV disponibile solo dal ${fmtDate.format(OM_HIST_START)}.` : null);
    renderSourceInfo();
  } else {
    frames.show(pick.f.key, () => pick.s.layer(pick.f));
    setMapNote(pick.s.coverage && coverage.get(coverageKey(pick.s, c.lat, c.lng)) === null
      ? 'Verifica copertura radar in corso…' : null);
    if (state.playing) preloadNext(pick);
  }
}

function preloadNext(pick) {
  const next = pick.s.frameAt(state.t + (prefs.step || pick.f.stepMin || pick.s.stepMin) * MIN);
  if (next && next.key !== pick.f.key && pick.s.layer) frames.preload(next.key, () => pick.s.layer(next));
}

function setMapNote(text) {
  const n = $('map-note');
  n.textContent = text || '';
  n.hidden = !text;
}

const fmtFull = new Intl.DateTimeFormat('it-IT', { weekday: 'short', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
const fmtFullY = new Intl.DateTimeFormat('it-IT', { weekday: 'short', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
const fmtDate = new Intl.DateTimeFormat('it-IT', { day: 'numeric', month: 'long', year: 'numeric' });
const fmtMonth = new Intl.DateTimeFormat('it-IT', { month: 'short', year: 'numeric' });
const fmtHM = new Intl.DateTimeFormat('it-IT', { hour: '2-digit', minute: '2-digit' });
const fmtDay = new Intl.DateTimeFormat('it-IT', { weekday: 'short', day: 'numeric' });

function renderTimeLabel() {
  const d = state.t - Date.now();
  const sameYear = new Date(state.t).getFullYear() === new Date().getFullYear();
  $('time-main').textContent = (sameYear ? fmtFull : fmtFullY).format(state.t);
  $('time-rel').textContent = Math.abs(d) < 3 * MIN ? 'adesso' : d < 0 ? `${fmtAgo(-d)} fa` : `tra ${fmtAge(d)}`;
  $('time-main').title = 'UTC: ' + isoZ(state.t);
  $('slider').value = String(Math.round((state.t - state.center) / MIN / SLIDER_STEP) * SLIDER_STEP);
  $('slider').setAttribute('aria-valuetext', $('time-main').textContent);
  $('btn-live').classList.toggle('active', state.live);
  const gi = $('goto-time');
  if (document.activeElement !== gi) gi.value = toLocalInput(state.t);
}

// Oltre i due mesi si contano mesi e anni.
function fmtAgo(ms) {
  const days = ms / DAY;
  if (days < 60) return fmtAge(ms);
  if (days < 730) return `${Math.round(days / 30.44)} mesi`;
  return `${Math.floor(days / 365.25)} anni`;
}

const pad2 = n => String(n).padStart(2, '0');
function toLocalInput(t) {
  const d = new Date(t);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}
function updateGotoRange() {
  const [a, b] = tLimits(), gi = $('goto-time');
  gi.min = toLocalInput(a); gi.max = toLocalInput(b);
}
function gotoInputTime() {
  const gi = $('goto-time');
  const t = new Date(gi.value).getTime(); // "AAAA-MM-GGTHH:MM" senza fuso = ora locale
  if (!gi.value || !Number.isFinite(t) || !gi.checkValidity()) { gi.reportValidity(); return; }
  stopLoop(); play(false);
  setTime(t);
  gi.blur();
}

function renderSourceInfo() {
  const box = $('source-info');
  box.replaceChildren();
  renderRecap();
  const p = state.pick;
  if (!p) {
    box.append(el('span', { class: 'muted', text: prefs.mode === 'auto' || prefs.layer !== 'precip' ? 'Nessun dato disponibile' : `${byId[prefs.mode].short}: nessun dato in questo istante` }));
    return;
  }
  const kindTxt = frameKindLabel(p.s, p.f);
  box.append(
    el('span', { class: 'dot' }),
    el('strong', { text: p.s.short }),
    el('span', { class: 'badge ' + p.s.kind, text: KIND_LABEL[p.s.kind] }),
    el('span', { class: 'muted', text: ` ${kindTxt} · frame ${fmtHM.format(p.f.time)} · rating ${rating.score(p.s.id).toFixed(0)}` }),
  );
  box.firstChild.style.background = p.s.color;
  const alts = state.cands.filter(c => c.s !== p.s).slice(0, 3).map(c => `${c.s.short} (${c.eff.toFixed(0)})`);
  if (alts.length) box.append(el('span', { class: 'muted alt', text: ' · alternative: ' + alts.join(', ') }));
  renderConditions(box, p);
}

// Temperatura, pioggia, vento e indice UV al centro della mappa (serie puntuale del modello).
function renderConditions(box, p) {
  const c = map.getCenter();
  const parts = [];
  const temp = pointValueAt(state.t, 'temperature_2m');
  if (temp != null) parts.push(`${Math.round(temp)} °C`);
  const rain = p.s.id === 'openmeteo' && prefs.layer === 'precip' ? modelGrid.valueAt(c.lat, c.lng, p.f.time) : pointValueAt(state.t, 'precipitation');
  if (rain != null && Number.isFinite(rain)) parts.push(`pioggia ${rain.toFixed(1)} mm/h`);
  const ws = pointValueAt(state.t, 'wind_speed_10m'), wd = pointValueAt(state.t, 'wind_direction_10m');
  const wg = pointValueAt(state.t, 'wind_gusts_10m');
  if (ws != null) parts.push(`vento ${Math.round(ws)} km/h${wd != null ? ' da ' + compass(wd) : ''}${wg != null ? `, raffiche ${Math.round(wg)}` : ''}`);
  const cond = el('span', { class: 'cond' });
  box.append(cond);
  if (parts.length) cond.append(el('span', { class: 'muted', text: ' · al centro (modello): ' + parts.join(' · ') }));
  const o = Math.abs(state.t - Date.now()) < 3 * HOUR ? rainOutlook() : null;
  if (o) cond.append(el('span', { class: 'badge rain', text: rainText(o), title: 'Previsione del modello a 15 minuti al centro della mappa (soglia 0,2 mm/h)' }));
  const uv = pointValueAt(state.t, 'uv_index');
  if (uv == null) return;
  const cat = uvCategory(uv), max = uvDayMax(state.t);
  const maxTxt = max ? ` · max del giorno ${Math.round(max.v)} (${uvCategory(max.v).label}) alle ${fmtHM.format(max.t)}` : '';
  const badge = el('span', { class: 'badge uv', text: `UV ${Math.round(uv)} ${cat.label}`, title: cat.advice + (max && max.v >= 3 ? ` Picco del giorno: ${uvCategory(max.v).advice}` : '') });
  const col = UV_STOPS.findLast(st => Math.max(uv, 0.5) >= st[0])[1];
  badge.style.background = `rgb(${col[0]},${col[1]},${col[2]})`;
  badge.style.color = uv >= 8 || uv < 3 ? '#fff' : '#111';
  cond.append(badge, el('span', { class: 'muted', text: maxTxt }));
}

// Pioggia in arrivo (o che smette) al centro nelle prossime 3 h, dalla serie del modello a 15 min.
const RAIN_ON = 0.2, RAIN_OFF = 0.1; // mm/h, con isteresi per non oscillare
function rainOutlook(now = Date.now()) {
  const ser = rainNow || point; // con gli avvisi attivi una serie propria, valida anche se la timeline è nel passato
  if (!ser || ser.dt > 15 * MIN) return null;
  const cur = pointValueAt(now, 'precipitation', ser);
  if (cur == null) return null;
  const raining = cur >= RAIN_ON;
  for (let t = floorTo(now, 15) + 15 * MIN; t <= now + 3 * HOUR; t += 15 * MIN) {
    const v = pointValueAt(t, 'precipitation', ser);
    if (v == null) return null;
    if (raining ? v < RAIN_OFF : v >= RAIN_ON) return { raining, at: t, v };
  }
  return raining ? { raining, at: null, v: cur } : null;
}
function rainText(o) {
  if (o.raining) return o.at ? `🌧 piove, smette verso le ${fmtHM.format(o.at)}` : '🌧 piove per le prossime 3 h';
  return `🌧 pioggia verso le ${fmtHM.format(o.at)} (tra ~${fmtAge(o.at - Date.now())}, ${o.v.toFixed(1)} mm/h)`;
}
// Notifica locale (nessun server push) quando la pioggia è prevista entro 30 min; una sola per evento.
let notifiedAt = null;
// Prossime ore di pioggia al centro, a 15 min, indipendenti dalla finestra della timeline (solo con gli avvisi attivi).
let rainNow = null;
async function fetchRainNow() {
  const c = map.getCenter();
  if (!prefs.notify || (rainNow && Date.now() - rainNow.at < 15 * MIN && map.distance([rainNow.lat, rainNow.lon], c) < 5000)) return checkRainNotify();
  try {
    const { body } = await omFetch(`https://api.open-meteo.com/v1/forecast?latitude=${c.lat.toFixed(3)}&longitude=${wrapLon(c.lng).toFixed(3)}` +
      '&minutely_15=precipitation&past_minutely_15=4&forecast_minutely_15=24&timezone=GMT&models=best_match');
    const times = body?.minutely_15?.time, vals = body?.minutely_15?.precipitation;
    if (!Array.isArray(times) || !times.length || !Array.isArray(vals)) throw new Error('dati mancanti');
    // mm per quarto d'ora → mm/h, come la serie puntuale
    rainNow = { lat: c.lat, lon: c.lng, at: Date.now(), t0: Date.parse(times[0] + 'Z'), dt: 15 * MIN,
      series: { precipitation: vals.map(v => (Number.isFinite(v) ? v * 4 : NaN)) } };
  } catch { /* si riprova al prossimo minuto; intanto vale la serie della timeline */ }
  checkRainNotify();
  renderSourceInfo();
}
async function checkRainNotify() {
  if (!prefs.notify || !('Notification' in window) || Notification.permission !== 'granted') return;
  const o = rainOutlook();
  if (!o || o.raining || o.at - Date.now() > 30 * MIN || o.at === notifiedAt) return;
  notifiedAt = o.at;
  const opts = { body: `${rainText(o)} al centro della mappa (previsione del modello)`, icon: 'icon-192.png', tag: 'rain' };
  try {
    const reg = await navigator.serviceWorker?.getRegistration();
    if (reg) await reg.showNotification('Radar Meteo', opts); else new Notification('Radar Meteo', opts);
  } catch { /* notifiche non disponibili in questo contesto */ }
}

function uvDayMax(t) {
  const ser = point?.series.uv_index;
  if (!ser) return null;
  const d0 = new Date(t); d0.setHours(0, 0, 0, 0);
  const d1 = new Date(d0); d1.setDate(d1.getDate() + 1);
  let best = null;
  for (let i = 0; i < ser.length; i++) {
    const ti = point.t0 + i * point.dt;
    if (ti >= d0.getTime() && ti < d1.getTime() && Number.isFinite(ser[i]) && (!best || ser[i] > best.v)) best = { v: ser[i], t: ti };
  }
  return best;
}

// ------------------------------------------------------------------ riepilogo previsioni
// Riquadro richiudibile sulla mappa: temperatura minima e massima nella zona visibile
// (griglia del modello) e previsione giorno per giorno al centro (serie puntuale).
const dayStart = t => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };
const nextDay = t => { const d = new Date(t); d.setDate(d.getDate() + 1); return d.getTime(); };
const tempColor = rampColor(TEMP_STOPS);
const WMO_ICON = [[95, '⛈️', 'temporale'], [85, '🌨️', 'rovesci di neve'], [80, '🌦️', 'rovesci'], [71, '🌨️', 'neve'],
  [61, '🌧️', 'pioggia'], [51, '🌦️', 'pioviggine'], [45, '🌫️', 'nebbia'], [3, '☁️', 'coperto'], [1, '⛅', 'parz. nuvoloso'], [0, '☀️', 'sereno']];
const wmoIcon = code => WMO_ICON.find(([c]) => code >= c) || WMO_ICON[WMO_ICON.length - 1];

// Punti della griglia che cadono nella vista, più una maglia interpolata (a zoom alti
// la vista può contenere pochissimi punti della griglia).
function zoneSamples(d, b) {
  const out = [];
  const s = Math.max(-MAX_LAT, b.getSouth()), n = Math.min(MAX_LAT, b.getNorth());
  const w = b.getWest(), width = Math.min(360, b.getEast() - w);
  for (let r = 0; r < d.ny; r++) {
    const lat = latOfY(d.yN - (r + 0.5) * (d.yN - d.yS) / d.ny);
    if (lat < s || lat > n) continue;
    for (let c = 0; c < d.nx; c++) {
      const lon = d.w + (c + 0.5) * (d.e - d.w) / d.nx;
      if (mod360(lon - w) <= width) out.push([r, c]);
    }
  }
  const K = 7;
  for (let i = 0; i < K; i++) for (let j = 0; j < K; j++) {
    const r = rowPos(d, s + (n - s) * i / (K - 1)), c = colPos(d, w + width * j / (K - 1));
    if (Number.isFinite(r) && Number.isFinite(c)) out.push([r, c]);
  }
  return out;
}
function zoneRange(d, samples, idxs) {
  let min = Infinity, max = -Infinity;
  for (const idx of idxs) {
    if (idx < 0 || idx >= d.len) continue;
    const a = gridSlice(d, 'temperature_2m', idx);
    for (const [r, c] of samples) {
      const v = bilinear(d, a, r, c);
      if (Number.isFinite(v)) { if (v < min) min = v; if (v > max) max = v; }
    }
  }
  return min <= max ? { min, max } : null;
}

// Riepilogo giornaliero al centro: min/max temperatura, pioggia totale, vento massimo, UV massimo, tempo prevalente.
function pointDays(from, n) {
  if (!point) return [];
  const ser = point.series, days = [];
  for (let d0 = dayStart(from), k = 0; k < n; k++, d0 = nextDay(d0)) {
    const d1 = nextDay(d0), day = { t: d0, min: Infinity, max: -Infinity, rain: 0, wind: 0, uv: 0, code: -1, hours: 0 };
    const hPer = point.dt / HOUR; // ore per campione (1 o 0,25)
    for (let i = Math.ceil((d0 - point.t0) / point.dt); point.t0 + i * point.dt < d1; i++) {
      const tp = ser.temperature_2m[i];
      if (!Number.isFinite(tp)) continue;
      day.hours += hPer;
      day.min = Math.min(day.min, tp); day.max = Math.max(day.max, tp);
      // la precipitazione al campione i (in mm/h) è quella del passo precedente
      if (Number.isFinite(ser.precipitation[i + 1])) day.rain += ser.precipitation[i + 1] * hPer;
      if (Number.isFinite(ser.wind_speed_10m[i])) day.wind = Math.max(day.wind, ser.wind_speed_10m[i]);
      if (Number.isFinite(ser.uv_index[i])) day.uv = Math.max(day.uv, ser.uv_index[i]);
      if (Number.isFinite(ser.weather_code?.[i])) day.code = Math.max(day.code, ser.weather_code[i]);
    }
    if (day.hours >= 12) days.push(day);
  }
  return days;
}

const recapCtl = L.control({ position: 'topright' });
let recapBox = null, recapKey = '', recapGridTimer = null, recapGridFail = '';
recapCtl.onAdd = () => {
  recapBox = el('div', { class: 'recap' });
  L.DomEvent.disableClickPropagation(recapBox);
  L.DomEvent.disableScrollPropagation(recapBox);
  return recapBox;
};
recapCtl.addTo(map);

// Se la vista non ha una griglia del modello (es. pioggia da radar) la si carica a parte, con calma.
function scheduleRecapGrid() {
  clearTimeout(recapGridTimer);
  recapGridTimer = setTimeout(async () => {
    const key = `${map.getBounds().toBBoxString()}|${floorTo(state.t, 15)}`;
    if (key === recapGridFail) return;
    try { await modelGrid.ensure(state.t, () => false); } catch { recapGridFail = key; }
    recapKey = '';
    renderRecap();
  }, 1200);
}

const fmtT = v => `${Math.round(v)}°`;
function rangeChip(r, label) {
  const box = el('span', { class: 'recap-range', title: label });
  for (const [v, cls] of [[r.min, 'lo'], [r.max, 'hi']]) {
    const c = tempColor(v), chip = el('b', { class: cls, text: fmtT(v) });
    chip.style.borderColor = `rgb(${c[0]},${c[1]},${c[2]})`;
    box.append(chip);
  }
  return box;
}

function renderRecap() {
  if (!recapBox) return;
  const b = map.getBounds(), z = map.getZoom(), h = floorTo(state.t, 15), d0 = dayStart(state.t);
  const grid = modelGrid.cache.find(g => modelGrid._fits(g, b, z, state.t));
  const key = [grid?.id, b.toBBoxString(), h, point?.t0, point?.lat, point?.lon, prefs.recap].join('|');
  if (key === recapKey) return;
  recapKey = key;
  if (!grid && prefs.recap && state.pick?.s.id !== 'openmeteo') scheduleRecapGrid();

  let now = null, day = null;
  if (grid) {
    const samples = zoneSamples(grid, b), i0 = Math.round((h - grid.t0) / grid.dt);
    now = zoneRange(grid, samples, [i0]);
    const idxs = [];
    for (let t = d0, d1 = nextDay(d0); t < d1; t += grid.dt) idxs.push(Math.round((t - grid.t0) / grid.dt));
    day = zoneRange(grid, samples, idxs);
  }
  const days = pointDays(state.t, 7);

  const open = prefs.recap;
  const head = el('button', { class: 'recap-head', 'aria-expanded': String(open), title: open ? 'Riduci il riepilogo' : 'Mostra il riepilogo delle previsioni' },
    el('strong', { text: d0 < dayStart(Date.now()) ? 'Riepilogo' : 'Previsioni' }));
  const sum = day || (days[0] && days[0].t === d0 ? days[0] : null);
  if (days[0]?.code >= 0) head.append(el('span', { class: 'recap-icon', text: wmoIcon(days[0].code)[1] }));
  if (sum) head.append(rangeChip(sum, day ? 'Minima e massima del giorno nella zona visibile' : 'Minima e massima del giorno al centro'));
  head.append(el('span', { class: 'recap-chev', 'aria-hidden': 'true', text: open ? '▾' : '▸' }));
  head.addEventListener('click', () => { prefs.recap = !prefs.recap; savePrefs(); recapKey = ''; renderRecap(); });
  recapBox.replaceChildren(head);
  if (!open) return;

  const body = el('div', { class: 'recap-body' });
  const zone = el('div', { class: 'recap-zone' }, el('div', { class: 'muted small', text: 'Temperatura nella zona visibile' }));
  if (now || day) {
    if (now) zone.append(el('div', { class: 'recap-line' }, el('span', { text: `alle ${fmtHM.format(h)}` }), rangeChip(now, 'Minima e massima nella zona visibile, ora selezionata')));
    if (day) zone.append(el('div', { class: 'recap-line' }, el('span', { text: fmtDay.format(d0) }), rangeChip(day, 'Minima e massima del giorno nella zona visibile')));
  } else zone.append(el('div', { class: 'muted small', text: grid ? 'Nessun dato per quest’ora' : 'Carico la griglia del modello…' }));
  body.append(zone);

  if (days.length) {
    const lo = Math.min(...days.map(x => x.min)), hi = Math.max(...days.map(x => x.max)), span = Math.max(1, hi - lo);
    const list = el('div', { class: 'recap-days' }, el('div', { class: 'muted small', text: 'Al centro della mappa' }));
    for (const x of days) {
      const [, icon, desc] = x.code >= 0 ? wmoIcon(x.code) : [0, '', ''];
      const bar = el('span', { class: 'recap-bar' }), fill = el('i');
      const c0 = tempColor(x.min), c1 = tempColor(x.max);
      fill.style.left = `${(x.min - lo) / span * 100}%`;
      fill.style.width = `${Math.max(4, (x.max - x.min) / span * 100)}%`;
      fill.style.background = `linear-gradient(90deg, rgb(${c0.slice(0, 3)}), rgb(${c1.slice(0, 3)}))`;
      bar.append(fill);
      const extra = [x.rain >= 0.1 ? `${x.rain < 10 ? x.rain.toFixed(1) : Math.round(x.rain)} mm` : '', `${Math.round(x.wind)} km/h`].filter(Boolean).join(' · ');
      const row = el('button', {
        class: 'recap-day' + (x.t === d0 ? ' sel' : ''),
        title: `${fmtDay.format(x.t)}: ${desc ? desc + ', ' : ''}min ${Math.round(x.min)} °C, max ${Math.round(x.max)} °C, pioggia ${x.rain.toFixed(1)} mm, vento max ${Math.round(x.wind)} km/h, UV max ${Math.round(x.uv)}. Vai a mezzogiorno.`,
      },
        el('span', { class: 'recap-dname', text: fmtDay.format(x.t) }),
        el('span', { class: 'recap-icon', text: icon }),
        el('span', { class: 'recap-min', text: fmtT(x.min) }), bar, el('span', { class: 'recap-max', text: fmtT(x.max) }),
        el('span', { class: 'recap-extra muted', text: extra }));
      row.addEventListener('click', () => { stopLoop(); play(false); setTime(x.t + 12 * HOUR); });
      list.append(row);
    }
    body.append(list);
  } else body.append(el('div', { class: 'muted small', text: 'Previsione al centro non disponibile' }));
  recapBox.append(body);
}

// ------------------------------------------------------------------ serie puntuale + timeline
const POINT_PARAMS = ['temperature_2m', 'precipitation', 'wind_speed_10m', 'wind_direction_10m', 'wind_gusts_10m', 'uv_index', 'weather_code'];
let point = null; // { lat, lon, h0, h1, t0, dt, series: { param: valori ogni dt (15 min o 1 h) } }
let pointTimer = null, pointSeq = 0;
function schedulePointFetch() {
  clearTimeout(pointTimer);
  pointTimer = setTimeout(fetchPoint, 700);
}
// Copre l'intera finestra della timeline (giorni UTC interi), dall'archivio adatto all'epoca.
async function fetchPoint() {
  const c = map.getCenter(), [a, b] = tRange();
  const h0 = Math.max(OM_START, floorTo(a, 1440) - DAY), h1 = Math.min(omEnd(), floorTo(b, 1440) + DAY);
  if (point && Date.now() - point.at < 30 * MIN && map.distance([point.lat, point.lon], c) < 5000 && point.h0 <= Math.max(OM_START, a - HOUR) && point.h1 >= Math.min(omEnd(), b)) return;
  const lat = c.lat.toFixed(3), lon = (((c.lng + 540) % 360) - 180).toFixed(3);
  const ep = omEndpoint(h0), day = x => isoZ(x).slice(0, 10), seq = ++pointSeq;
  const q15 = ep.kind !== 'era5', block = q15 ? 'minutely_15' : 'hourly'; // come la griglia: 15 min dove esiste
  try {
    const { body } = await omFetch(`${ep.url}?latitude=${lat}&longitude=${lon}` +
      `&${block}=${POINT_PARAMS.join(',')}&start_date=${day(h0)}&end_date=${day(h1)}&timezone=GMT${ep.models ? '&models=best_match' : ''}`);
    if (seq !== pointSeq) return; // nel frattempo è partita una richiesta per un'altra finestra o luogo
    const times = body?.[block]?.time;
    if (!Array.isArray(times) || !Array.isArray(body[block].precipitation)) throw new Error('dati mancanti');
    const series = {};
    for (const p of POINT_PARAMS) {
      const vals = Array.isArray(body[block][p]) ? body[block][p] : [];
      // pioggia a 15 min: mm per quarto d'ora → mm/h, come nella serie oraria
      series[p] = vals.map(v => (Number.isFinite(v) ? (q15 && p === 'precipitation' ? v * 4 : v) : NaN));
    }
    point = { lat: c.lat, lon: c.lng, h0, h1: floorTo(h1, 1440) + DAY - HOUR, t0: Date.parse(times[0] + 'Z'), dt: q15 ? 15 * MIN : HOUR, at: Date.now(), series };
    checkRainNotify();
  } catch (e) {
    if (seq !== pointSeq) return;
    if (!e.rateLimited) point = null; // con il limite raggiunto si tiene l'ultima serie: si riprova dopo la pausa
  }
  drawTimeline();
  renderSourceInfo();
}
// Precipitazione: somma dell'ora successiva a t; le altre variabili: valore istantaneo all'ora di t.
function pointValueAt(t, param, ser = point) {
  if (!ser) return null;
  const i = Math.round((floorTo(t, ser.dt / MIN) - ser.t0) / ser.dt) + (param === 'precipitation' ? 1 : 0);
  const v = ser.series[param]?.[i];
  return Number.isFinite(v) ? v : null;
}

const tlCanvas = $('timeline');
// Finestra visibile della timeline e limiti assoluti: dal dato più vecchio
// (rianalisi ERA5, 1940) a +15 giorni.
function tRange() { return [state.center - prefs.span * MIN, state.center + prefs.span * MIN]; }
function tLimits() { return [OM_START, state.now + FUTURE_MIN * MIN]; }
const THUMB = 8; // metà larghezza del cursore dello slider: allinea canvas e slider
function xOf(t, w) { const [a, b] = tRange(); return THUMB + (t - a) / (b - a) * (w - 2 * THUMB); }
function tOf(x, w) { const [a, b] = tRange(); return a + clamp((x - THUMB) / (w - 2 * THUMB), 0, 1) * (b - a); }

function drawTimeline() {
  const dpr = window.devicePixelRatio || 1;
  const w = tlCanvas.clientWidth, h = tlCanvas.clientHeight;
  if (!w || !h) return;
  if (tlCanvas.width !== Math.round(w * dpr)) { tlCanvas.width = Math.round(w * dpr); tlCanvas.height = Math.round(h * dpr); }
  const ctx = tlCanvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  const css = getComputedStyle(document.body);
  const fg = css.getPropertyValue('--fg-muted').trim() || '#888';
  const [a, b] = tRange();

  // Tacche: ore o giorni secondo lo zoom, etichette distanziate almeno ~44 px.
  ctx.font = '10px system-ui, sans-serif';
  ctx.fillStyle = fg; ctx.strokeStyle = fg;
  const pxM = (w - 2 * THUMB) / ((b - a) / MIN);
  const lab = [5, 10, 15, 30, 60, 120, 180, 360, 720, 1440, 2880, 4320, 10080].find(st => st * pxM >= 44) ?? 10080;
  const tick = Math.min(lab, 1440);
  const d = new Date(a); d.setHours(0, tick < 1440 ? Math.floor((d.getHours() * 60 + d.getMinutes()) / tick) * tick : 0, 0, 0);
  for (let k = 0; d.getTime() <= b; d.setMinutes(d.getMinutes() + tick)) {
    const t = d.getTime(), m = d.getHours() * 60 + d.getMinutes();
    if (t < a) continue;
    const midnight = m === 0;
    if (midnight) k++;
    const x = xOf(t, w);
    ctx.globalAlpha = midnight ? 0.35 : 0.15;
    ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke();
    if (lab < 1440 ? m % lab === 0 : midnight && k % (lab / 1440) === 0) {
      ctx.globalAlpha = 0.8;
      ctx.fillText(midnight ? fmtDay.format(t) : fmtHM.format(t), x + 2, h - 2);
    }
  }
  ctx.globalAlpha = 1;
  // Lontano da oggi: mese e anno della finestra, in alto a destra.
  if (Date.now() < a || Date.now() > b) {
    const m0 = fmtMonth.format(a), m1 = fmtMonth.format(b), txt = m0 === m1 ? m0 : `${m0} – ${m1}`;
    ctx.font = '600 11px system-ui, sans-serif'; ctx.textAlign = 'right'; ctx.fillStyle = css.getPropertyValue('--fg').trim() || '#000';
    ctx.fillText(txt, w - THUMB, 11);
    ctx.textAlign = 'left'; ctx.font = '10px system-ui, sans-serif';
  }

  // Variabile corrente al centro (modello) – barre orarie
  const barBase = h - 13, barMax = barBase - Math.min(26, h * 0.4);
  const cfg = VARS[prefs.layer], ser = point?.series[cfg.params[0]];
  if (ser) {
    for (let i = cfg.offset; i < ser.length; i++) {
      const v = ser[i];
      if (!(v > cfg.min)) continue;
      const t1 = point.t0 + (i - cfg.offset) * point.dt;
      const x = xOf(t1, w), x2 = xOf(t1 + point.dt, w);
      const hh = Math.max(1, cfg.bar(v) * barMax);
      const c = cfg.color(Math.max(v, cfg.stops[0][0]));
      ctx.fillStyle = `rgba(${c[0]},${c[1]},${c[2]},0.9)`;
      ctx.fillRect(x, barBase - hh, Math.max(1, x2 - x), hh);
    }
  }

  // Disponibilità delle fonti al centro mappa (una riga per fonte)
  const c = map.getCenter();
  let row = 0;
  for (const s of SOURCES) {
    if (disabled.has(s.id) || coverageOf(s, c.lat, c.lng) === false) continue;
    if (prefs.layer !== 'precip' && s.kind !== 'model') continue;
    const win = s.window();
    if (!win) continue;
    const y = 2 + row * 4;
    const x0 = xOf(Math.max(a, win.start), w), x1 = xOf(Math.min(b, win.obsEnd ?? win.end), w), x2 = xOf(Math.min(b, win.end), w);
    ctx.fillStyle = s.color;
    if (x1 > x0) ctx.fillRect(x0, y, Math.max(2, x1 - x0), 3);
    if (x2 > x1) { ctx.globalAlpha = 0.4; ctx.fillRect(x1, y, x2 - x1, 3); ctx.globalAlpha = 1; }
    row++;
  }

  // Adesso e cursore
  const xn = xOf(Date.now(), w);
  ctx.fillStyle = '#ef4444'; ctx.fillRect(xn - 0.5, 0, 1.5, h);
  const xc = xOf(state.t, w);
  ctx.fillStyle = css.getPropertyValue('--fg').trim() || '#000';
  ctx.fillRect(xc - 1, 0, 2, h);
}

function timelineLegend() {
  const box = $('tl-legend');
  box.replaceChildren();
  const c = map.getCenter(), [a, b] = tRange();
  for (const s of SOURCES) {
    const win = s.window();
    if (disabled.has(s.id) || coverageOf(s, c.lat, c.lng) === false || !win || win.end < a || win.start > b) continue;
    if (prefs.layer !== 'precip' && s.kind !== 'model') continue;
    const sw = el('i'); sw.style.background = s.color;
    box.append(el('span', {}, sw, s.short));
  }
  const cfg = VARS[prefs.layer];
  const bar = el('i', { class: 'bars' });
  bar.style.background = `linear-gradient(${cfg.stops.map(st => `rgb(${st[1].slice(0, 3)})`).reverse().join(', ')})`;
  box.append(el('span', {}, bar, cfg.barLabel));
}

// ------------------------------------------------------------------ pannello rating
function renderRatings() {
  const body = $('ratings-body');
  body.replaceChildren();
  const c = map.getCenter();
  const sorted = [...SOURCES].sort((x, y) => rating.score(y.id) - rating.score(x.id));
  for (const s of sorted) {
    const st = rating.state[s.id];
    const cov = coverageOf(s, c.lat, c.lng);
    const chk = el('input', { type: 'checkbox', title: 'Usa questa fonte in modalità automatica' });
    chk.checked = !disabled.has(s.id);
    chk.addEventListener('change', () => {
      if (chk.checked) disabled.delete(s.id); else disabled.add(s.id);
      prefs.disabled = [...disabled]; savePrefs(); scheduleUpdate(); timelineLegend();
    });
    const bar = el('div', { class: 'score-bar' }, el('div'));
    bar.firstChild.style.width = clamp(st.score, 0, 100) + '%';
    bar.firstChild.style.background = s.color;
    const hist = el('div', { class: 'hist', title: 'Ultime sonde (verde = ok, rosso = errore)' });
    for (const h of st.history.slice(-16)) hist.append(el('i', { class: h.ok ? 'ok' : 'ko' }));
    const link = el('a', { href: s.homepage, target: '_blank', rel: 'noopener noreferrer', text: s.name });
    const stato = st.ok == null ? 'in verifica…' : st.ok ? 'ok' : 'errore: ' + st.error;
    body.append(el('tr', { class: cov === false ? 'nocov' : '' },
      el('td', {}, chk),
      el('td', {}, link, el('div', { class: 'muted small', text: `${KIND_LABEL[s.kind]} · ${s.resKm} km · ogni ${s.stepMin} min · ${stato}` })),
      el('td', { class: 'center', text: cov === true ? '✔' : cov === false ? '✖' : '?' }),
      el('td', {}, el('div', { class: 'score' }, el('b', { text: st.score.toFixed(0) }), bar)),
      el('td', { class: 'num', text: Math.round(st.reliab * 100) + '%' }),
      el('td', { class: 'num', text: st.ms != null && st.ok ? Math.round(st.ms) + ' ms' : '—' }),
      el('td', { class: 'num', text: st.latest && st.ok ? (s.kind === 'model' ? '—' : fmtAge(Date.now() - st.latest)) : '—' }),
      el('td', {}, hist),
    ));
  }
  renderMatrix();
  const last = rating.lastRun;
  $('ratings-when').textContent = last
    ? `Ultima valutazione: ${fmtHM.format(last)} · prossima alle ${fmtHM.format(last + RATE_INTERVAL)}`
    : 'Valutazione in corso…';
}

// Tabella risoluzione × frequenza: ogni cella elenca le fonti con quella combinazione, un clic le forza.
function setMode(id) {
  prefs.mode = id; $('mode').value = id; savePrefs(); scheduleUpdate();
  if (!$('ratings').hidden) renderRatings();
}
function renderMatrix() {
  const steps = [...new Set(SOURCES.map(s => s.stepMin))].sort((x, y) => x - y);
  const res = [...new Set(SOURCES.map(s => s.resKm))].sort((x, y) => x - y);
  const c = map.getCenter();
  const head = el('tr', {}, el('th', { text: 'km \\ ogni' }), ...steps.map(st => el('th', { text: st < 60 ? `${st} min` : `${st / 60} h` })));
  const rows = res.map(km => el('tr', {}, el('th', { text: `${String(km).replace('.', ',')} km` }),
    ...steps.map(st => el('td', {}, ...SOURCES.filter(s => s.resKm === km && s.stepMin === st).map(s => {
      const cls = [prefs.mode === s.id && 'active', coverageOf(s, c.lat, c.lng) === false && 'nocov'].filter(Boolean).join(' ');
      const b = el('button', { class: cls, title: `${s.name} · ${KIND_LABEL[s.kind]}`, text: s.short, onclick: () => setMode(s.id) });
      b.style.borderLeftColor = s.color;
      return b;
    })))));
  $('matrix').replaceChildren(el('thead', {}, head), el('tbody', {}, ...rows));
  $('btn-auto').classList.toggle('active', prefs.mode === 'auto');
}

// ------------------------------------------------------------------ controlli tempo
function setTime(t, { live = false } = {}) {
  const [lo, hi] = tLimits();
  t = clamp(t, lo, hi);
  const [a, b] = tRange();
  if (live) setCenter(state.now);
  else if (t < a || t > b) setCenter(t);
  state.t = t;
  state.live = live;
  scheduleUpdate();
}
// Sposta la finestra della timeline senza uscire dai limiti (a 30 g: centro mai oltre adesso, futuro visibile per intero).
function setCenter(c) {
  const [lo, hi] = tLimits();
  c = clamp(floorTo(c, SLIDER_STEP), lo + prefs.span * MIN, Math.max(state.now, hi - prefs.span * MIN));
  state.follow = c === state.now;
  if (c === state.center) return;
  state.center = c;
  schedulePointFetch();
  timelineLegend();
}

// Cambia lo zoom della timeline: con x (px sulla timeline) l'istante sotto il puntatore resta fermo,
// altrimenti la finestra si centra sull'istante mostrato.
function setZoom(span, x) {
  span = Math.round(clamp(span, SPANS[0], SPANS.at(-1)));
  let c = state.live ? state.now : state.t;
  if (x != null) {
    const w = tlCanvas.clientWidth, f = clamp((x - THUMB) / (w - 2 * THUMB), 0, 1);
    c = tOf(x, w) - (2 * f - 1) * span * MIN;
  }
  prefs.span = span; savePrefs();
  const sel = $('zoom'), custom = sel.querySelector('option[data-custom]');
  if (SPANS.includes(span)) { custom?.remove(); sel.value = String(span); }
  else {
    const o = custom || sel.appendChild(el('option', { 'data-custom': '' }));
    const m = 2 * span;
    o.value = String(span);
    o.textContent = m < 1440 ? `${Math.round(m / 6) / 10} h`.replace('.', ',') : `${Math.round(m / 144) / 10} g`.replace('.', ',');
    sel.value = o.value;
  }
  $('slider').min = String(-span); $('slider').max = String(span);
  setCenter(c);
  schedulePointFetch(); timelineLegend(); scheduleUpdate();
}
// Ora locale arrotondata per difetto al passo (così 1 g e 6 h cadono sulla mezzanotte locale).
const localFloor = (t, st) => { const o = new Date(t).getTimezoneOffset() * MIN; return floorTo(t - o, st) + o; };

function latestObservation() {
  if (prefs.layer !== 'precip') return Date.now();
  const c = map.getCenter();
  let best = null;
  for (const s of SOURCES) {
    if (s.kind === 'model' || disabled.has(s.id) || coverageOf(s, c.lat, c.lng) === false) continue;
    const w = s.window();
    if (!w) continue;
    const t = Math.min(w.obsEnd ?? w.end, Date.now());
    const eff = rating.score(s.id);
    if (!best || eff > best.eff) best = { t, eff };
  }
  return best ? best.t : Date.now();
}
const goLive = () => setTime(latestObservation(), { live: true });

function step(dir) {
  if (prefs.step) {
    const t = localFloor(state.t, prefs.step);
    stopLoop();
    return setTime(dir > 0 ? t + prefs.step * MIN : t < state.t ? t : t - prefs.step * MIN);
  }
  const st = state.pick ? state.pick.f.stepMin || state.pick.s.stepMin : SLIDER_STEP;
  const base = state.pick ? state.pick.f.time : state.t;
  stopLoop();
  setTime(base + dir * st * MIN);
}

let playTimer = null;
function play(on) {
  state.playing = on;
  $('btn-play').textContent = on ? '❚❚' : '▶';
  $('btn-play').title = on ? 'Pausa (spazio)' : 'Riproduci (spazio)';
  $('btn-play').setAttribute('aria-label', on ? 'Pausa' : 'Riproduci');
  clearInterval(playTimer);
  frames.setMax(on ? 8 : 3);
  if (!on) return;
  const tick = () => {
    const st = prefs.step || (state.pick ? state.pick.f.stepMin || state.pick.s.stepMin : 10);
    let t = (prefs.step ? localFloor(state.t, st) : state.pick ? state.pick.f.time : state.t) + st * MIN;
    if (state.loop && t > state.loop.end) t = state.loop.start;
    if (t > tLimits()[1]) return play(false);
    setTime(t);
  };
  playTimer = setInterval(tick, Number($('speed').value));
}
function stopLoop() { state.loop = null; $('btn-loop').classList.remove('active'); }

// ------------------------------------------------------------------ ricerca luoghi
let searchSeq = 0;
async function search(q) {
  const list = $('search-results'), seq = ++searchSeq;
  list.replaceChildren();
  q = q.trim().slice(0, 100);
  if (q.length < 2) { list.hidden = true; return; }
  list.hidden = false;
  list.append(el('li', { class: 'muted', text: 'Ricerca…' }));
  try {
    const { body } = await safeFetch(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(q)}&count=8&language=it&format=json`);
    if (seq !== searchSeq) return; // nel frattempo è partita una ricerca più recente
    list.replaceChildren();
    const res = Array.isArray(body?.results) ? body.results : [];
    if (!res.length) list.append(el('li', { class: 'muted', text: 'Nessun risultato' }));
    for (const r of res) {
      if (!Number.isFinite(r.latitude) || !Number.isFinite(r.longitude)) continue;
      const label = [r.name, r.admin1, r.country].filter(x => typeof x === 'string' && x).join(', ');
      const li = el('li', { tabindex: '0', text: label });
      const choose = () => { goTo(r.latitude, r.longitude, label, 9); list.hidden = true; $('search').value = label; };
      li.addEventListener('click', choose);
      li.addEventListener('keydown', e => { if (e.key === 'Enter') choose(); });
      list.append(li);
    }
  } catch (e) {
    if (seq === searchSeq) list.replaceChildren(el('li', { class: 'muted', text: 'Errore di ricerca: ' + e.message }));
  }
}

function goTo(lat, lon, label, zoom) {
  map.setView([lat, lon], zoom ?? Math.max(map.getZoom(), 8));
  placeMarker.setLatLng([lat, lon]);
  prefs.mark = [lat, lon];
  prefs.place = label;
  $('place').textContent = label;
  savePrefs();
}

// ------------------------------------------------------------------ eventi UI
function bindUI() {
  const slider = $('slider');
  slider.step = String(SLIDER_STEP);
  setZoom(prefs.span);
  $('zoom').addEventListener('change', e => setZoom(Number(e.target.value)));
  tlCanvas.addEventListener('wheel', e => {
    e.preventDefault();
    const dy = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1); // righe/pagine → px
    setZoom(prefs.span * Math.exp(clamp(dy, -200, 200) * 0.003), e.clientX - tlCanvas.getBoundingClientRect().left);
  }, { passive: false });
  const stepSel = $('step');
  stepSel.value = String(prefs.step);
  stepSel.addEventListener('change', () => { prefs.step = Number(stepSel.value); savePrefs(); });
  slider.addEventListener('input', () => { stopLoop(); setTime(state.center + Number(slider.value) * MIN); });

  // Un dito/mouse sceglie l'istante; due dita fanno zoom (pinch).
  const pts = new Map();
  let pinch = null;
  const fromPointer = e => {
    const r = tlCanvas.getBoundingClientRect();
    stopLoop(); setTime(tOf(e.clientX - r.left, r.width));
  };
  const spread = () => { const [a, b] = [...pts.values()]; return Math.abs(a - b); };
  tlCanvas.addEventListener('pointerdown', e => {
    tlCanvas.setPointerCapture(e.pointerId);
    pts.set(e.pointerId, e.clientX);
    if (pts.size === 2) pinch = { d: Math.max(20, spread()), span: prefs.span };
    else if (pts.size === 1) fromPointer(e);
  });
  tlCanvas.addEventListener('pointermove', e => {
    if (!pts.has(e.pointerId)) return;
    pts.set(e.pointerId, e.clientX);
    if (!pinch) return fromPointer(e);
    const [a, b] = [...pts.values()];
    setZoom(pinch.span * pinch.d / Math.max(20, spread()), (a + b) / 2 - tlCanvas.getBoundingClientRect().left);
  });
  const release = e => { pts.delete(e.pointerId); if (pts.size < 2) pinch = null; };
  tlCanvas.addEventListener('pointerup', release);
  tlCanvas.addEventListener('pointercancel', release);

  $('btn-prev').addEventListener('click', () => step(-1));
  $('btn-next').addEventListener('click', () => step(1));
  $('btn-play').addEventListener('click', () => play(!state.playing));
  $('btn-live').addEventListener('click', () => { stopLoop(); goLive(); });
  $('btn-loop').addEventListener('click', () => {
    if (state.loop) { stopLoop(); play(false); return; }
    const end = latestObservation();
    state.loop = { start: end - 2 * HOUR, end };
    $('btn-loop').classList.add('active');
    setTime(state.loop.start);
    play(true);
  });
  $('btn-day-back').addEventListener('click', () => { stopLoop(); setTime(state.t - DAY); });
  $('btn-day-fwd').addEventListener('click', () => { stopLoop(); setTime(state.t + DAY); });
  $('btn-month-back').addEventListener('click', () => { stopLoop(); setTime(state.t - 30 * DAY); });
  $('btn-month-fwd').addEventListener('click', () => { stopLoop(); setTime(state.t + 30 * DAY); });
  $('btn-oldest').addEventListener('click', () => { stopLoop(); play(false); setTime(tLimits()[0]); });
  $('speed').addEventListener('change', () => { if (state.playing) play(true); });
  updateGotoRange();
  $('btn-goto').addEventListener('click', gotoInputTime);
  $('goto-time').addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); gotoInputTime(); }
    if (e.key === 'Escape') { e.target.blur(); renderTimeLabel(); }
  });

  const opacity = $('opacity');
  opacity.value = String(prefs.opacity);
  opacity.addEventListener('input', () => { prefs.opacity = Number(opacity.value); frames.setOpacity(prefs.opacity); setFieldOpacity(prefs.opacity); savePrefs(); });

  const mode = $('mode');
  mode.append(el('option', { value: 'auto', text: 'Automatica (fonte migliore)' }));
  for (const s of SOURCES) mode.append(el('option', { value: s.id, text: s.short }));
  mode.value = prefs.mode;
  mode.addEventListener('change', () => setMode(mode.value));
  $('btn-auto').addEventListener('click', () => setMode('auto'));

  const layer = $('layer');
  layer.value = prefs.layer;
  mode.disabled = prefs.layer !== 'precip';
  layer.addEventListener('change', () => {
    prefs.layer = layer.value; savePrefs();
    mode.disabled = prefs.layer !== 'precip';
    if (state.live) state.t = latestObservation();
    timelineLegend(); drawTimeline(); scheduleUpdate();
  });

  for (const box of document.querySelectorAll('#overlays input')) {
    box.checked = prefs.overlays.includes(box.value);
    box.addEventListener('change', () => {
      prefs.overlays = OVERLAYS.filter(o => o === box.value ? box.checked : prefs.overlays.includes(o));
      savePrefs(); scheduleUpdate();
    });
  }

  const base = $('basemap');
  base.value = prefs.basemap;
  base.addEventListener('change', () => { prefs.basemap = base.value; savePrefs(); setBasemap(base.value); drawTimeline(); });

  const input = $('search');
  let st;
  input.addEventListener('input', () => { clearTimeout(st); st = setTimeout(() => search(input.value), 400); });
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter') { clearTimeout(st); search(input.value); }
    if (e.key === 'Escape') $('search-results').hidden = true;
    if (e.key === 'ArrowDown') $('search-results').querySelector('li[tabindex]')?.focus();
  });
  document.addEventListener('click', e => { if (!e.target.closest('.search')) $('search-results').hidden = true; });

  $('btn-share').addEventListener('click', async () => {
    writeHash(true);
    try {
      if (navigator.share) await navigator.share({ title: 'Radar Meteo', url: location.href });
      else { await navigator.clipboard.writeText(location.href); setMapNote('Link copiato negli appunti'); setTimeout(() => setMapNote(null), 2500); }
    } catch { /* condivisione annullata o appunti non disponibili */ }
  });

  const bell = $('btn-notify');
  bell.classList.toggle('active', prefs.notify);
  bell.addEventListener('click', async () => {
    if (prefs.notify) { prefs.notify = false; rainNow = null; }
    else if (!('Notification' in window)) { setMapNote('Notifiche non supportate da questo browser'); return; }
    else if (await Notification.requestPermission() === 'granted') { prefs.notify = true; notifiedAt = null; fetchRainNow(); }
    else { setMapNote('Notifiche bloccate: abilitale nelle impostazioni del browser'); return; }
    savePrefs(); bell.classList.toggle('active', prefs.notify);
  });

  $('btn-locate').addEventListener('click', () => {
    if (!navigator.geolocation) return setMapNote('Geolocalizzazione non disponibile');
    navigator.geolocation.getCurrentPosition(
      p => goTo(p.coords.latitude, p.coords.longitude, MY_POS, 9),
      e => setMapNote('Posizione non disponibile: ' + e.message),
      { enableHighAccuracy: false, timeout: 10000, maximumAge: 300000 });
  });

  // Menu impostazioni (solo layout mobile; su desktop i controlli sono sempre visibili).
  const menu = $('btn-menu'), settings = $('settings');
  const setMenu = open => { settings.classList.toggle('open', open); menu.setAttribute('aria-expanded', String(open)); menu.classList.toggle('active', open); };
  menu.addEventListener('click', e => { e.stopPropagation(); setMenu(!settings.classList.contains('open')); });
  document.addEventListener('click', e => { if (!e.target.closest('#settings, #btn-menu')) setMenu(false); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape') { setMenu(false); $('ratings').hidden = true; } });
  $('btn-ratings').addEventListener('click', () => setMenu(false));
  $('btn-share').addEventListener('click', () => setMenu(false));
  $('btn-notify').addEventListener('click', () => setMenu(false));

  $('btn-ratings').addEventListener('click', () => {
    const p = $('ratings');
    p.hidden = !p.hidden;
    if (!p.hidden) renderRatings();
  });
  $('btn-ratings-close').addEventListener('click', () => { $('ratings').hidden = true; });
  $('btn-rerate').addEventListener('click', async () => {
    $('btn-rerate').disabled = true;
    await rating.rateAll();
    $('btn-rerate').disabled = false;
  });

  document.addEventListener('keydown', e => {
    if (e.target.closest('input:not(#slider), select, textarea, a')) return; // i controlli usano i propri tasti
    if (e.key === 'ArrowLeft') { e.preventDefault(); e.shiftKey ? setTime(state.t - HOUR) : step(-1); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); e.shiftKey ? setTime(state.t + HOUR) : step(1); }
    else if (e.key === ' ' && !e.target.matches('button')) { e.preventDefault(); play(!state.playing); }
    else if (e.key === '+' || e.key === '=') setZoom(prefs.span / 2);
    else if (e.key === '-') setZoom(prefs.span * 2);
  });

  map.on('moveend', () => {
    const c = map.getCenter();
    prefs.lat = c.lat; prefs.lon = ((c.lng + 540) % 360) - 180; prefs.zoom = map.getZoom(); savePrefs();
    schedulePointFetch();
    fetchRainNow();
    timelineLegend();
    if (!$('ratings').hidden) renderRatings();
    scheduleUpdate();
  });
  window.addEventListener('resize', drawTimeline);
  // Su mobile l'altezza della mappa cambia con le righe della barra inferiore e con le barre del browser.
  new ResizeObserver(() => { map.invalidateSize({ pan: false }); drawTimeline(); }).observe($('map'));
}

// ------------------------------------------------------------------ avvio
window.addEventListener('error', e => setMapNote('Errore: ' + e.message));
window.addEventListener('unhandledrejection', e => setMapNote('Errore: ' + (e.reason?.message || e.reason)));
function reanchor() {
  state.now = floorTo(Date.now(), SLIDER_STEP);
  if (state.follow) { state.center = state.now; schedulePointFetch(); }
  updateGotoRange();
  if (state.live) state.t = latestObservation();
  scheduleUpdate();
  fetchRainNow();
}

bindUI();
if (sharedTime != null) setTime(sharedTime);
$('place').textContent = prefs.place;
rating.onChange(() => {
  if (state.live) state.t = latestObservation();
  scheduleUpdate();
  timelineLegend();
  if (!$('ratings').hidden) renderRatings();
});
rating.start();
// App installabile (solo in contesto sicuro: HTTPS o 127.0.0.1; in LAN via HTTP il browser lo nega).
if ('serviceWorker' in navigator && window.isSecureContext) navigator.serviceWorker.register('sw.js').catch(() => {});
window.addEventListener('offline', () => setMapNote('Sei offline: i dati meteo non sono disponibili.'));
window.addEventListener('online', () => { setMapNote(null); scheduleUpdate(); schedulePointFetch(); });
setInterval(reanchor, MIN);
schedulePointFetch();
fetchRainNow();
timelineLegend();
drawTimeline();
setMapNote('Valutazione delle fonti in corso…');
