// Acceso a la API REST "Precios de Carburantes" del Ministerio (Geoportal de Gasolineras).
// La API permite CORS (*), así que se llama directamente desde el navegador.

import { timeZoneFor } from './horario.js';
import { idbGet, idbSet } from './store.js';
import { median } from './history.js';

// El 03/12/2026 el Ministerio la trasladó aquí desde sedeaplicaciones.minetur.gob.es (que da 503).
// Es la dirección que usa el propio Geoportal: geoportalgasolineras.es/rest/properties/urlSedeAplicaciones
const BASE = 'https://energia.serviciosmin.gob.es/ServiciosRESTCarburantes/PreciosCarburantes';

/** Solo GLP y gasolinas. Los IDs son los de /Listados/ProductosPetroliferos. */
export const FUELS = [
  { id: '17', label: 'GLP', long: 'GLP (autogás)' },
  { id: '1', label: '95', long: 'Gasolina 95 E5' },
  { id: '23', label: '95 E10', long: 'Gasolina 95 E10' },
  { id: '20', label: '95 Premium', long: 'Gasolina 95 E5 Premium' },
  { id: '3', label: '98', long: 'Gasolina 98 E5' },
  { id: '21', label: '98 E10', long: 'Gasolina 98 E10' },
];
export const fuelById = id => FUELS.find(f => f.id === id);

const CACHE_TTL = 30 * 60 * 1000;          // 30 min: el Ministerio actualiza varias veces al día
const KEY_CAT = 'surtidor:v1:catalogo';
const keyFuel = id => `surtidor:v1:precios:${id}`;

const num = s => {
  const v = parseFloat(String(s ?? '').replace(',', '.'));
  return Number.isFinite(v) ? v : NaN;
};

async function getJSON(path, { timeout = 30000, retries = 1 } = {}) {
  for (let attempt = 0; ; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeout);
    try {
      const res = await fetch(`${BASE}/${path}`, { signal: ctrl.signal, headers: { Accept: 'application/json' } });
      if (!res.ok) throw new Error(`El Ministerio respondió ${res.status}`);
      const data = await res.json();
      if (data.ResultadoConsulta && data.ResultadoConsulta !== 'OK') throw new Error(`Consulta rechazada: ${data.ResultadoConsulta}`);
      return data;
    } catch (err) {
      if (attempt >= retries) {
        throw err.name === 'AbortError' ? new Error('El servidor del Ministerio tarda demasiado en responder') : err;
      }
    } finally {
      clearTimeout(timer);
    }
  }
}

// ---------- Caché local (IndexedDB; ver store.js) ----------

/** Catálogo de estaciones compartido por todos los combustibles. */
export const catalog = new Map();
const CAT_FIELDS = ['id', 'name', 'addr', 'cp', 'muni', 'loc', 'prov', 'idProv', 'idMuni', 'lat', 'lon', 'horario'];

/** Se resuelve cuando el catálogo guardado ya está en memoria. */
const ready = (async () => {
  // Versiones anteriores guardaban todo en localStorage: se libera ese espacio.
  try {
    for (const k of Object.keys(localStorage)) if (k === KEY_CAT || k.startsWith('surtidor:v1:precios:')) localStorage.removeItem(k);
  } catch { /* sin almacenamiento */ }
  const rows = await idbGet(KEY_CAT);
  if (!Array.isArray(rows)) return;
  for (const r of rows) {
    const s = Object.fromEntries(CAT_FIELDS.map((f, i) => [f, r[i]]));
    s.tz = timeZoneFor(s.idProv);
    if (!catalog.has(s.id)) catalog.set(s.id, s);
  }
})();

function saveCatalog() {
  return idbSet(KEY_CAT, [...catalog.values()].map(s => CAT_FIELDS.map(f => s[f])));
}

function tidy(text) {
  // "AVENIDA CONSTITUCION, 12" -> "Avenida Constitucion, 12" (los datos vienen en mayúsculas)
  return String(text || '').toLowerCase().replace(/(^|[\s(\-/])([a-záéíóúñü])/g, (m, a, b) => a + b.toUpperCase()).trim();
}

function toStation(e) {
  return {
    id: e.IDEESS,
    name: (e['Rótulo'] || 'Sin rótulo').trim(),
    addr: tidy(e['Dirección']),
    cp: e['C.P.'],
    muni: e.Municipio,
    loc: e.Localidad,
    prov: tidy(e.Provincia),
    idProv: e.IDProvincia,
    idMuni: e.IDMunicipio,
    lat: num(e.Latitud),
    lon: num(e['Longitud (WGS84)']),
    horario: e.Horario,
    tz: timeZoneFor(e.IDProvincia),
  };
}

/** "12/11/2026 0:36:47" -> Date (hora de Madrid, aproximada como CET/CEST). */
export function parseFecha(s) {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})\s+(\d{1,2}):(\d{2})/.exec(s || '');
  return m ? { text: `${m[1]}/${m[2]}/${m[3]} ${m[4].padStart(2, '0')}:${m[5]}`, d: m[1], mo: m[2], y: m[3] } : { text: s || '' };
}

/**
 * Precios actuales de un combustible en toda España.
 * `fecha` es la hora a la que el Ministerio generó la respuesta (la de la consulta, no la del
 * último cambio de cada gasolinera); `fetchedAt` es cuándo los descargó esta web.
 * Si el Ministerio no responde se usa la copia de respaldo de la web (`backup: true`) o, sin ella o si es
 * más antigua, los últimos guardados en este dispositivo (`offline: true`).
 * @returns {Promise<{fecha: string, prices: Map<string, number>, fromCache: boolean, fetchedAt: number, offline?: boolean, backup?: boolean}>}
 */
export async function loadFuel(fuelId, { force = false } = {}) {
  await ready;
  const cached = await idbGet(keyFuel(fuelId));
  const usable = cached && Array.isArray(cached.p) && cached.p.length > 0 && cached.p.every(([id]) => catalog.has(id));
  const fromCache = extra => ({ fecha: cached.fecha, prices: new Map(cached.p), fromCache: true, fetchedAt: cached.t, ...extra });
  if (!force && usable && Date.now() - cached.t < CACHE_TTL) return fromCache();
  let data, backup = false;
  try {
    data = await getJSON(`EstacionesTerrestres/FiltroProducto/${fuelId}`);
    // A veces responde «OK» con la lista vacía: es un fallo suyo, igual que si no respondiera.
    if (!data.ListaEESSPrecio?.length) throw new Error('El Ministerio ha respondido sin ningún precio');
  } catch (err) {
    // El Ministerio no responde: se prueba la copia de respaldo que la web publica cada hora, si es
    // más reciente que lo guardado en este dispositivo.
    const b = await loadBackup(fuelId);
    if (b && !(usable && cached.t >= b.Hora)) { data = b; backup = true; }
    else if (usable) return fromCache({ offline: true });
    else throw err;
  }
  const prices = new Map();
  for (const e of data.ListaEESSPrecio) {
    const p = num(e.PrecioProducto);
    if (!Number.isFinite(p) || p <= 0) continue;
    const s = toStation(e);
    if (!Number.isFinite(s.lat) || !Number.isFinite(s.lon)) continue;
    catalog.set(s.id, s);
    prices.set(s.id, p);
  }
  saveCatalog();
  // Con la copia de respaldo, la hora que vale es la de sus datos, no la de la descarga.
  const fetchedAt = backup ? data.Hora : Date.now();
  idbSet(keyFuel(fuelId), { t: fetchedAt, fecha: data.Fecha, p: [...prices] });
  return { fecha: data.Fecha, prices, fromCache: false, fetchedAt, ...(backup && { backup: true }) };
}

/**
 * Copia de respaldo de los precios, con el mismo formato que la API (la genera scripts/respaldo.mjs
 * cada hora y se publica junto a la web). `null` si no hay o no se puede leer.
 */
async function loadBackup(fuelId) {
  const base = import.meta.env?.BASE_URL ?? '/';
  try {
    const res = await fetch(`${base}respaldo/precios-${fuelId}.json`, { cache: 'no-cache', signal: AbortSignal.timeout(30000) });
    if (!res.ok) return null;
    const data = await res.json();
    return Array.isArray(data.ListaEESSPrecio) && data.ListaEESSPrecio.length && Number.isFinite(data.Hora) ? data : null;
  } catch {
    return null;
  }
}

// ---------- Histórico ----------
function ddmmyyyy(date) {
  const p = new Intl.DateTimeFormat('es-ES', { timeZone: 'Europe/Madrid', day: '2-digit', month: '2-digit', year: 'numeric' })
    .formatToParts(date);
  const g = t => p.find(x => x.type === t).value;
  return `${g('day')}-${g('month')}-${g('year')}`;
}
const daysAgo = n => new Date(Date.now() - n * 86400000);

const histCache = new Map();
async function histOnce(key, path) {
  if (!histCache.has(key)) {
    histCache.set(key, getJSON(path, { timeout: 20000 }).then(d => {
      const m = new Map();
      for (const e of d.ListaEESSPrecio) {
        const p = num(e.PrecioProducto);
        if (Number.isFinite(p) && p > 0) m.set(e.IDEESS, p);
      }
      return m;
    }).catch(err => { histCache.delete(key); throw err; }));
  }
  return histCache.get(key);
}

/** Precios de una provincia para un combustible hace `n` días. */
export function provinceHistory(idProv, fuelId, n) {
  const f = ddmmyyyy(daysAgo(n));
  return histOnce(`p:${f}:${idProv}:${fuelId}`, `EstacionesTerrestresHist/FiltroProvinciaProducto/${f}/${idProv}/${fuelId}`);
}

/**
 * Serie de precios de una estación en los últimos `days` días (un punto cada `step` días).
 * @returns {Promise<Array<{date: Date, price: number}>>}
 */
export async function stationHistory(station, fuelId, { days = 30, step = 3 } = {}) {
  const points = [];
  for (let n = days; n >= 1; n -= step) points.push(n);
  const results = await Promise.allSettled(points.map(n => {
    const f = ddmmyyyy(daysAgo(n));
    return histOnce(`m:${f}:${station.idMuni}:${fuelId}`,
      `EstacionesTerrestresHist/FiltroMunicipioProducto/${f}/${station.idMuni}/${fuelId}`)
      .then(m => ({ date: daysAgo(n), price: m.get(station.id) }));
  }));
  return results
    .filter(r => r.status === 'fulfilled' && Number.isFinite(r.value.price))
    .map(r => r.value);
}

/**
 * Mediana diaria del precio de un combustible en una provincia durante los últimos `days` días.
 * Los días pasados no cambian, así que se guardan y solo se piden al Ministerio los que faltan.
 * @returns {Promise<Array<{day: string, value: number}>>}
 */
export async function provinceDailyMedians(idProv, fuelId, days = 56) {
  const key = `surtidor:v1:medianas:${idProv}:${fuelId}`;
  const saved = (await idbGet(key)) || {};
  const iso = n => { const [d, m, y] = ddmmyyyy(daysAgo(n)).split('-'); return `${y}-${m}-${d}`; };
  const wanted = Array.from({ length: days }, (_, i) => i + 1);
  const missing = wanted.filter(n => !(iso(n) in saved));
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(6, missing.length) }, async () => {
    while (next < missing.length) {
      const n = missing[next++];
      try {
        const m = await histOnce(`p:${ddmmyyyy(daysAgo(n))}:${idProv}:${fuelId}`,
          `EstacionesTerrestresHist/FiltroProvinciaProducto/${ddmmyyyy(daysAgo(n))}/${idProv}/${fuelId}`);
        if (!m.size) continue;              // respuesta vacía: se vuelve a pedir otro rato
        saved[iso(n)] = m.size >= 3 ? median([...m.values()]) : null;
      } catch { /* ese día se volverá a pedir otro rato */ }
    }
  }));
  const keep = new Set(wanted.map(iso));
  for (const d of Object.keys(saved)) if (!keep.has(d)) delete saved[d];
  if (missing.length) idbSet(key, saved);
  return Object.entries(saved).filter(([, v]) => v != null).map(([day, value]) => ({ day, value }));
}

// ---------- Búsqueda de lugares ----------
const norm = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();

let placeIndex = null, placeIndexSize = 0;
function buildPlaceIndex() {
  if (placeIndex && placeIndexSize === catalog.size) return placeIndex;
  const byMuni = new Map(), byCp = new Map();
  for (const s of catalog.values()) {
    const k = `${s.idMuni}`;
    const m = byMuni.get(k) || { label: `${tidy(s.muni)} (${s.prov})`, key: norm(s.muni), lat: 0, lon: 0, n: 0 };
    m.lat += s.lat; m.lon += s.lon; m.n++;
    byMuni.set(k, m);
    const c = byCp.get(s.cp) || { label: `${s.cp} · ${tidy(s.loc)}`, key: s.cp, lat: 0, lon: 0, n: 0 };
    c.lat += s.lat; c.lon += s.lon; c.n++;
    byCp.set(s.cp, c);
  }
  const fin = x => ({ ...x, lat: x.lat / x.n, lon: x.lon / x.n });
  placeIndex = { munis: [...byMuni.values()].map(fin), cps: [...byCp.values()].map(fin) };
  placeIndexSize = catalog.size;
  return placeIndex;
}

/** Sugerencias locales por municipio o código postal (sin salir del navegador). */
export function searchPlaces(query, limit = 8) {
  const q = norm(query);
  if (q.length < 2) return [];
  const { munis, cps } = buildPlaceIndex();
  if (/^\d{2,5}$/.test(q)) return cps.filter(c => c.key.startsWith(q)).slice(0, limit);
  const starts = munis.filter(m => m.key.startsWith(q));
  const contains = munis.filter(m => !m.key.startsWith(q) && m.key.includes(q));
  return [...starts.sort((a, b) => b.n - a.n), ...contains].slice(0, limit);
}

/** Búsqueda de direcciones en OpenStreetMap (solo si no hay coincidencias locales). */
export async function geocode(query) {
  const url = `https://nominatim.openstreetmap.org/search?format=jsonv2&countrycodes=es&limit=5&accept-language=es&q=${encodeURIComponent(query)}`;
  const res = await fetch(url, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error('No se pudo buscar la dirección');
  const list = await res.json();
  return list.map(r => ({ label: r.display_name.split(',').slice(0, 3).join(','), lat: +r.lat, lon: +r.lon }));
}
