// Copia de respaldo de los precios, para cuando la API del Ministerio no responde.
// La ejecuta GitHub Actions cada hora (ver .github/workflows/pages.yml) y deja los archivos junto a la web:
//   respaldo/precios-<idCombustible>.json  con el mismo formato que la API (EstacionesTerrestres/FiltroProducto)
//   respaldo/ids.json                      coordenadas -> [IDEESS, IDProvincia, IDMunicipio, Municipio]
//   respaldo/estado.json                   de dónde salen los datos y de cuándo son
//
// Orden de fuentes:
//   1. La API del Ministerio (una sola petición con todos los combustibles).
//   2. El Geoportal de Gasolineras, del mismo Ministerio: su Excel con todos los precios (se rehace cada hora)
//      no trae el número de cada gasolinera, así que se busca por coordenadas en ids.json y, para las que
//      falten, en el buscador del Geoportal (los números son los mismos que los de la API).
//   3. Si nada responde, se vuelve a publicar la copia anterior, para no perderla.
// Nunca termina con error: si falla, la web se publica igualmente.
//
// Uso: node scripts/respaldo.mjs <carpeta de salida> [url de la web publicada]

import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const OUT = process.argv[2] || 'dist/respaldo';
const SITE = (process.argv[3] || process.env.SITE_URL || 'https://jbbadia.github.io/surtidor/').replace(/\/?$/, '/');
// Dirección actual de la API (desde el 03/12/2026) y la anterior, por si vuelve a usarse.
const APIS = [
  'https://energia.serviciosmin.gob.es/ServiciosRESTCarburantes/PreciosCarburantes',
  'https://sedeaplicaciones.minetur.gob.es/ServiciosRESTCarburantes/PreciosCarburantes',
];
const GEO = 'https://geoportalgasolineras.es';
const UA = { 'User-Agent': 'repostaje-respaldo (GitHub Actions)' };

/** Combustibles de la web (mismos IDs que src/api.js) y su nombre en la API y en el Excel, sin «Precio». */
export const FUELS = {
  17: 'gases licuados del petroleo',
  1: 'gasolina 95 e5',
  23: 'gasolina 95 e10',
  20: 'gasolina 95 e5 premium',
  3: 'gasolina 98 e5',
  21: 'gasolina 98 e10',
};

export const norm = s => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
const num = s => { const v = parseFloat(String(s ?? '').replace(',', '.')); return Number.isFinite(v) ? v : NaN; };
/** Clave de una gasolinera por sus coordenadas, igual venga de la API, del Excel o del buscador. */
export const coordKey = (lat, lon) => `${num(lat).toFixed(5)}|${num(lon).toFixed(5)}`;
/** Columna de precio de cada combustible: «Precio Gasolina 95 E5» (API) o «Precio gasolina 95 E5» (Excel). */
export function priceColumns(names) {
  const cols = {};
  for (const [id, key] of Object.entries(FUELS)) {
    const c = names.find(n => norm(n).replace(/^precio /, '') === key);
    if (c != null) cols[id] = c;
  }
  return cols;
}

/** «03/12/2026 15:00[:30]» en hora de Madrid -> milisegundos. */
export function madridTime(s) {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?/.exec(s || '');
  if (!m) return NaN;
  const asUTC = Date.UTC(+m[3], +m[2] - 1, +m[1], +m[4], +m[5], +(m[6] || 0));
  // Diferencia de Madrid con UTC en ese momento (1 h en invierno, 2 h en verano).
  const p = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Madrid', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
    .formatToParts(new Date(asUTC));
  const g = t => +p.find(x => x.type === t).value;
  const shown = Date.UTC(g('year'), g('month') - 1, g('day'), g('hour'), g('minute'), g('second'));
  return asUTC - (shown - asUTC);
}

async function get(url, { timeout = 60000, retries = 2, json = true, ...init } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(url, { ...init, headers: { ...UA, ...init.headers }, signal: AbortSignal.timeout(timeout) });
      if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
      return json ? await res.json() : Buffer.from(await res.arrayBuffer());
    } catch (err) {
      if (attempt >= retries) throw new Error(`${url}: ${err.message}`);
      await new Promise(r => setTimeout(r, 3000 * (attempt + 1)));
    }
  }
}

/** Una fila con el formato de la API (solo los campos que usa la web). */
const row = (s, price) => ({
  IDEESS: s.id, 'Rótulo': s.name, 'Dirección': s.addr, 'C.P.': s.cp, Municipio: s.muni, Localidad: s.loc,
  Provincia: s.prov, IDProvincia: s.idProv, IDMunicipio: s.idMuni, Latitud: s.lat, 'Longitud (WGS84)': s.lon,
  Horario: s.horario, PrecioProducto: price,
});

// ---------- 1. API del Ministerio ----------
export function fromApi(data) {
  const list = data.ListaEESSPrecio || [];
  const cols = priceColumns(Object.keys(list[0] || {}));
  const byFuel = Object.fromEntries(Object.keys(FUELS).map(id => [id, []]));
  const ids = {};
  for (const e of list) {
    const s = {
      id: e.IDEESS, name: e['Rótulo'], addr: e['Dirección'], cp: e['C.P.'], muni: e.Municipio, loc: e.Localidad,
      prov: e.Provincia, idProv: e.IDProvincia, idMuni: e.IDMunicipio, lat: e.Latitud, lon: e['Longitud (WGS84)'], horario: e.Horario,
    };
    ids[coordKey(s.lat, s.lon)] = [s.id, s.idProv, s.idMuni, s.muni];
    for (const [id, col] of Object.entries(cols)) if (num(e[col]) > 0) byFuel[id].push(row(s, e[col]));
  }
  return { byFuel, ids, fecha: data.Fecha };
}

/** Rechaza un resultado sin GLP o sin gasolina 95: así no pisa la copia buena. */
export function checkResult(result) {
  if (!result.byFuel[17].length || !result.byFuel[1].length) throw new Error('respuesta sin precios');
  return result;
}

// ---------- 2. Geoportal ----------
/** Filas del Excel del Geoportal (la cabecera empieza por «Provincia»; antes va la fecha). */
export function excelRows(rows) {
  const fecha = String(rows.find(r => norm(r?.[0]) === 'fecha:')?.[1] || '');
  const h = rows.findIndex(r => norm(r?.[0]) === 'provincia');
  if (h < 0) throw new Error('el Excel no tiene la cabecera esperada');
  const head = rows[h].map(String);
  const col = name => head.findIndex(n => norm(n) === name);
  const c = {
    prov: col('provincia'), muni: col('municipio'), loc: col('localidad'), cp: col('codigo postal'), addr: col('direccion'),
    lon: col('longitud'), lat: col('latitud'), name: col('rotulo'), horario: col('horario'),
  };
  for (const [k, i] of Object.entries(c)) if (i < 0) throw new Error(`falta la columna «${k}» en el Excel`);
  const prices = Object.fromEntries(Object.entries(priceColumns(head)).map(([id, name]) => [id, head.indexOf(name)]));
  if (!(17 in prices)) throw new Error('el Excel no trae el GLP');
  const out = [];
  for (const r of rows.slice(h + 1)) {
    if (!r || !Number.isFinite(num(r[c.lat]))) continue;
    out.push({
      prov: String(r[c.prov] ?? ''), muni: String(r[c.muni] ?? ''), loc: String(r[c.loc] ?? ''), cp: String(r[c.cp] ?? ''),
      addr: String(r[c.addr] ?? ''), lat: String(r[c.lat]), lon: String(r[c.lon]), name: String(r[c.name] ?? ''),
      horario: String(r[c.horario] ?? ''),
      prices: Object.fromEntries(Object.entries(prices).map(([id, i]) => [id, String(r[i] ?? '')])),
    });
  }
  return { fecha, rows: out };
}

/** Junta las filas del Excel con los números de cada gasolinera. */
export function fromExcel({ fecha, rows }, ids) {
  const byFuel = Object.fromEntries(Object.keys(FUELS).map(id => [id, []]));
  let matched = 0;
  for (const r of rows) {
    const known = ids[coordKey(r.lat, r.lon)];
    if (!known) continue;
    matched++;
    const [id, idProv, idMuni, muni] = known;
    const s = { ...r, id, idProv, idMuni, muni: muni || r.muni };
    for (const [fuel, p] of Object.entries(r.prices)) if (num(p) > 0) byFuel[fuel].push(row(s, p));
  }
  return { byFuel, fecha, matched, total: rows.length };
}

/** Pregunta al buscador del Geoportal por las gasolineras (y municipios) de las provincias indicadas. */
async function geoportalIds(provNames, ids) {
  const { provincias } = await get(`${GEO}/rest/getProvincias`, { headers: { Accept: 'application/json' } });
  const wanted = new Set(provNames.map(norm));
  // «VALENCIA / VALÈNCIA» en el Excel, «VALENCIA/VALÈNCIA» u otra variante en la lista: se compara sin espacios.
  const squash = s => norm(s).replace(/[^a-z]/g, '');
  const wantedSq = new Set([...wanted].map(squash));
  let todo = provincias.filter(p => wantedSq.has(squash(p.nombre)) || [...wantedSq].some(w => w.includes(squash(p.nombre)) || squash(p.nombre).includes(w)));
  if (todo.length < wanted.size) todo = provincias;            // algún nombre no casa: se pregunta por todas
  let next = 0, added = 0;
  await Promise.all(Array.from({ length: 3 }, async () => {
    while (next < todo.length) {
      const p = todo[next++];
      const munis = await get(`${GEO}/rest/getMunicipios`, {
        method: 'POST', body: `idProvincia=${p.id}`,
        headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8' },
      });
      const muniId = new Map(munis.map(m => [norm(m.desMunicipio), String(m.id)]));
      const { estaciones = [] } = await get(`${GEO}/rest/busquedaEstaciones`, {
        method: 'POST', body: JSON.stringify({ tipoEstacion: 'EESS', idProvincia: p.id }), timeout: 120000,
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      });
      for (const { estacion: s } of estaciones) {
        if (!s?.id || !Number.isFinite(s.coordenadaY_dec)) continue;
        const k = coordKey(s.coordenadaY_dec, s.coordenadaX_dec);
        if (!ids[k]) added++;
        ids[k] = [String(s.id), p.id, muniId.get(norm(s.municipio)) ?? ids[k]?.[2] ?? null, s.municipio];
      }
    }
  }));
  return added;
}

async function fromGeoportal(previousIds) {
  const XLSX = await import('xlsx');
  const buf = await get(`${GEO}/resources/files/preciosEESS_es.xls`, { json: false, timeout: 180000 });
  const wb = XLSX.read(buf, { type: 'buffer' });
  const excel = excelRows(XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, raw: false, defval: '' }));
  const ids = { ...previousIds };
  const missing = excel.rows.filter(r => !ids[coordKey(r.lat, r.lon)]);
  if (missing.length) {
    const added = await geoportalIds([...new Set(missing.map(r => r.prov))], ids);
    console.log(`Buscador del Geoportal: ${added} gasolineras nuevas (${missing.length} sin número antes de preguntar).`);
  }
  const res = fromExcel(excel, ids);
  if (res.matched < res.total * 0.9) throw new Error(`solo se reconocen ${res.matched} de ${res.total} gasolineras del Excel`);
  return { ...res, ids };
}

// ---------- Copia anterior ----------
async function previous(name) {
  try { return await get(`${SITE}respaldo/${name}`, { retries: 1, timeout: 60000 }); } catch { return null; }
}

async function save(name, data) {
  await writeFile(join(OUT, name), JSON.stringify(data));
}

async function main() {
  await mkdir(OUT, { recursive: true });
  const now = new Date().toISOString();
  let result, origen;
  for (const api of APIS) {
    try {
      const data = await get(`${api}/EstacionesTerrestres/`, { timeout: 120000, retries: 1, headers: { Accept: 'application/json' } });
      if (data.ResultadoConsulta !== 'OK') throw new Error(`consulta rechazada: ${data.ResultadoConsulta}`);
      result = checkResult(fromApi(data));
      origen = 'ministerio';
      break;
    } catch (err) {
      console.log(`API del Ministerio: ${err.message}`);
    }
  }
  if (!result) {
    try {
      result = checkResult(await fromGeoportal((await previous('ids.json')) || {}));
      origen = 'geoportal';
      console.log(`Geoportal: ${result.matched} de ${result.total} gasolineras reconocidas.`);
    } catch (err2) {
      console.log(`Geoportal: ${err2.message}`);
    }
  }

  if (!result) {
    // Nada responde: se vuelve a publicar lo que ya había, para que la nueva versión de la web no lo borre.
    let kept = 0;
    for (const name of ['estado.json', 'ids.json', ...Object.keys(FUELS).map(id => `precios-${id}.json`)]) {
      const data = await previous(name);
      if (data) { await save(name, data); kept++; }
    }
    console.log(kept ? `Sin fuentes: se mantiene la copia anterior (${kept} archivos).` : 'Sin fuentes y sin copia anterior.');
    return;
  }

  const hora = madridTime(result.fecha);
  for (const [id, list] of Object.entries(result.byFuel)) {
    await save(`precios-${id}.json`, { Fecha: result.fecha, Hora: hora, Origen: origen, ResultadoConsulta: 'OK', ListaEESSPrecio: list });
  }
  await save('ids.json', result.ids);
  await save('estado.json', { origen, fecha: result.fecha, hora, generado: now, gasolineras: Object.fromEntries(Object.entries(result.byFuel).map(([id, l]) => [id, l.length])) });
  console.log(`Copia de respaldo (${origen}, ${result.fecha}): ${Object.entries(result.byFuel).map(([id, l]) => `${id}=${l.length}`).join(', ')}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(err => console.log(`Copia de respaldo no generada: ${err.message}`));
}
