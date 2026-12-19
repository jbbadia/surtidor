// Pestaña «Viaje»: formulario, cálculo de la ruta y dibujo de las paradas en el mapa.

import { fetchRoute, fetchVia } from './route.js';
import { openStatus } from './horario.js';
import { prepareRoute, alongRoute, thin, cheapPlan, fastPlan, withRank, detourKm } from './trip.js';
import { GLP, tankFor, consFor } from './car.js';
import { median } from './history.js';
import { catalog, fuelById, searchPlaces, geocode } from './api.js';

// Km a cada lado de la ruta en los que se buscan gasolineras. Son amplios para que la ruta «más
// barata» pueda desviarse si compensa; la «más rápida» elige siempre la más pegada a la carretera.
const GLP_CORRIDOR = 12, GAS_CORRIDOR = 6;
const NEAR_KM = 0.5;                           // «junto a la ruta»
// Ida y vuelta: las gasolineras que rodean el destino se pasan dos veces casi seguidas. Con menos
// de estos km entre una pasada y la otra, cuentan como una sola parada posible.
const TURN_KM = 30;
const uniq = list => [...new Map(list.map(s => [s.sid, s])).values()];
const ARRIVE = { 0.25: '1/4', 0.5: 'la mitad', 0.75: '3/4', 1: 'el depósito lleno' };
const WINDOW_KM = 15;                          // tramo de ruta, antes y después de la gasolinera, con el que se mide el desvío real
const BAD_DETOUR_KM = 15;                      // si el desvío real supera en esto al estimado, la gasolinera se descarta
const LEVELS = { 1: 'lleno', 0.75: 'a 3/4', 0.5: 'a la mitad', 0.25: 'a 1/4', 0.1: 'casi vacío' };

export function initTrip(ctx) {
  const { L, map, $, esc, euros, priceText, prefs, savePrefs, car } = ctx;
  const layer = L.layerGroup();
  const places = { from: null, to: null };
  let state = null;
  let mode = prefs.trip?.mode === 'fast' ? 'fast' : 'cheap';
  let visible = false;

  const num = (v, d = 1) => v.toFixed(d).replace('.', ',');
  function status(text, err = false) {
    const el = $('t-status');
    el.textContent = text; el.hidden = !text; el.classList.toggle('err', err);
  }

  // ---------- Salida y destino ----------
  function setPlace(key, it) {
    places[key] = { lat: it.lat, lon: it.lon, label: it.label };
    $(`t-${key}`).value = it.label;
  }
  function placeInput(key) {
    const input = $(`t-${key}`), ul = $(`t-${key}-sug`);
    let items = [];
    const show = list => {
      items = list;
      ul.innerHTML = list.map((it, i) => `<li role="option" data-i="${i}">${esc(it.label)}${it.hint ? `<small>${esc(it.hint)}</small>` : ''}</li>`).join('');
      ul.hidden = !list.length;
    };
    input.addEventListener('input', () => {
      places[key] = null;
      const text = input.value.trim();
      const local = searchPlaces(text, 6);
      show(local.length || text.length < 4 ? local : [{ label: `Buscar «${text}» como dirección`, hint: 'OpenStreetMap', geocode: text }]);
    });
    ul.addEventListener('mousedown', async e => {
      const li = e.target.closest('li');
      if (!li) return;
      e.preventDefault();
      const it = items[+li.dataset.i];
      if (!it.geocode) { setPlace(key, it); ul.hidden = true; return; }
      try {
        const found = await geocode(it.geocode);
        if (found.length) show(found); else { ul.hidden = true; status(`No encontramos «${it.geocode}» en España.`, true); }
      } catch (err) { status(err.message, true); }
    });
    input.addEventListener('blur', () => setTimeout(() => { ul.hidden = true; }, 150));
  }
  async function resolve(key, name) {
    if (places[key]) return places[key];
    const text = $(`t-${key}`).value.trim();
    if (!text) throw new Error(`Escribe ${name}.`);
    const hit = searchPlaces(text, 1)[0] || (await geocode(text))[0];
    if (!hit) throw new Error(`No encontramos «${text}» en España. Prueba con el municipio o el código postal.`);
    setPlace(key, hit);
    return places[key];
  }
  placeInput('from'); placeInput('to');
  $('t-here').addEventListener('click', () => {
    if (!('geolocation' in navigator)) { status('Tu navegador no permite obtener la ubicación.', true); return; }
    status('Buscando tu ubicación…');
    navigator.geolocation.getCurrentPosition(
      pos => { setPlace('from', { lat: pos.coords.latitude, lon: pos.coords.longitude, label: 'Mi ubicación' }); status(''); },
      () => status('No se pudo obtener tu ubicación. Escribe el municipio de salida.', true),
      { enableHighAccuracy: false, timeout: 12000, maximumAge: 300000 });
  });

  function fillFuelSelect() {
    const c = car();
    const cur = $('t-fuel').value || prefs.trip?.fuel || 'glp';
    $('t-fuel').innerHTML = `<option value="glp">GLP</option><option value="gas">${esc(fuelById(c.gasFuel).long)}</option>`;
    $('t-fuel').value = cur;
  }
  fillFuelSelect();
  if (prefs.trip) {
    if (prefs.trip.from) setPlace('from', prefs.trip.from);
    if (prefs.trip.to) setPlace('to', prefs.trip.to);
    if (prefs.trip.level) $('t-level').value = String(prefs.trip.level);
    if (prefs.trip.arrive) $('t-arrive').value = String(prefs.trip.arrive);
    $('t-round').checked = !!prefs.trip.round;
  }
  const syncBack = () => { $('t-back-wrap').hidden = !$('t-round').checked; };
  $('t-round').addEventListener('change', syncBack);
  syncBack();

  // ---------- Cálculo ----------
  function candidates(route, fuelId, corridor) {
    const data = ctx.fuelData.get(fuelId);
    if (!data) return [];
    const sts = [];
    for (const [id, p] of data.prices) {
      const s = catalog.get(id);
      if (s) sts.push({ id, lat: s.lat, lon: s.lon, price: ctx.effective(s, p) });
    }
    return alongRoute(route, sts, corridor);
  }

  $('trip-form').addEventListener('submit', async e => {
    e.preventDefault();
    const btn = $('t-go');
    if (btn.disabled) return;
    btn.disabled = true; btn.textContent = 'Calculando…';
    $('t-from-sug').hidden = true; $('t-to-sug').hidden = true;
    status('Calculando la ruta…');
    try {
      const from = await resolve('from', 'de dónde sales');
      const to = await resolve('to', 'a dónde vas');
      const c = car();
      const fuel = $('t-fuel').value === 'gas' ? c.gasFuel : GLP;
      const level = +$('t-level').value || 1;
      const round = $('t-round').checked;
      const arrive = +$('t-arrive').value || 0;
      const [r1, r2] = await Promise.all([fetchRoute(from, to), round ? fetchRoute(to, from) : null,
        ctx.ensureFuel(GLP).catch(() => null), ctx.ensureFuel(c.gasFuel).catch(() => null)]);
      // Sin precios no se puede planificar: mejor decirlo que dar un viaje sin gasolineras.
      if (!ctx.fuelData.get(fuel)) throw new Error('No se han podido cargar los precios. Vuelve a intentarlo en un momento.');
      const route1 = prepareRoute(r1.coords), route2 = r2 && prepareRoute(r2.coords);
      const legs = [{ km: route1.km, seconds: r1.seconds }, ...(r2 ? [{ km: route2.km, seconds: r2.seconds }] : [])];
      // Cuándo se sale: sirve para saber a qué hora se pasa por cada gasolinera y si estará abierta.
      // De la vuelta solo se sabe si se indica.
      const when = id => { const v = $(id).value, d = v ? new Date(v) : null; return d && !Number.isNaN(d.getTime()) ? d : null; };
      const depart = [when('t-when') || new Date(), round ? when('t-back') : null];
      const timed = x => {
        const t0 = depart[x.leg];
        if (!t0) return { ...x, eta: null, shut: false };
        const eta = t0.getTime() + legs[x.leg].seconds * 1000 * Math.min(1, x.legAt / legs[x.leg].km);
        const info = catalog.get(x.sid);
        // Cerrada al llegar, o que cierra en la media hora siguiente: no se cuenta con ella.
        const shut = [0, 30].some(m => openStatus(info.horario, new Date(eta + m * 60000), info.tz).state === 'closed');
        return { ...x, eta, shut };
      };
      // En ida y vuelta cada gasolinera puede aparecer dos veces: una a la ida y otra a la vuelta.
      const along = (fuelId, corridor) => {
        const a = candidates(route1, fuelId, corridor).map(s => timed({ ...s, sid: s.id, leg: 0, legAt: s.at }));
        if (!route2) return a;
        const b = candidates(route2, fuelId, corridor).map(s => timed({ ...s, sid: s.id, id: `${s.id}#v`, leg: 1, legAt: s.at, at: s.at + route1.km }));
        const out = new Map(a.map(s => [s.sid, s]));
        return [...a, ...b.filter(s => !out.has(s.sid) || s.at - out.get(s.sid).at > TURN_KM)];
      };
      const glp = along(GLP, GLP_CORRIDOR);
      const gas = along(c.gasFuel, GAS_CORRIDOR);
      const medGlp = glp.length ? median(uniq(glp).map(s => s.price)) : null;
      const medGas = gas.length ? median(uniq(gas).map(s => s.price)) : null;
      const isGlp = fuel === GLP;
      const cons = consFor(c, fuel), rangeKm = (tankFor(c, fuel) / cons) * 100;
      // Las que estarán cerradas cuando pases no cuentan para nada: ni en el plan, ni en el mapa, ni en las listas.
      const every = isGlp ? glp : gas, open = every.filter(s => !s.shut);
      const hidden = new Set(every.map(s => s.sid)).size - new Set(open.map(s => s.sid)).size;
      const cands = withRank(isGlp ? open : thin(open, 10, 2), cons, tankFor(c, fuel) * 0.6);
      const totalKm = route1.km + (route2 ? route2.km : 0);
      const o = {
        totalKm, rangeKm, startKm: level * rangeKm, cons,
        reserveKm: Math.min(isGlp ? 30 : 50, rangeKm * 0.15),
        gapCostPerKm: isGlp && medGas ? (c.gasCons / 100) * medGas : 0,
        // Si se para, que sea para echar algo: al menos 5 L (o el 15 % del depósito).
        minBuyKm: (Math.max(5, tankFor(c, fuel) * 0.15) / cons) * 100,
      };
      // Con cuánto se quiere llegar: esa parte del depósito, de la que el margen ya forma parte.
      o.arriveKm = arrive ? Math.max(0, arrive * rangeKm - o.reserveKm) : 0;
      state = {
        from, to, round, coords: r2 ? [r1.coords, r2.coords] : [r1.coords], km: totalKm, seconds: r1.seconds + (r2 ? r2.seconds : 0),
        legs, routes: [route1, ...(route2 ? [route2] : [])], depart,
        fuel, isGlp, level, arrive, cands, hidden, o, medGlp, medGas,
        avoid: new Set(), real: new Map(), rounds: 0, plans: null,
      };
      replan();
      prefs.trip = { from, to, level, arrive, round, fuel: isGlp ? 'glp' : 'gas', mode };
      savePrefs();
      status(r1.stale || r2?.stale ? 'El servicio de rutas no responde: usamos la ruta que tenías guardada.' : '');
      render();
      drawRoute(true);
    } catch (err) {
      status(err.message || 'No se pudo calcular la ruta.', true);
    } finally {
      btn.disabled = false; btn.textContent = 'Calcular ruta';
    }
  });

  /** Calcula los dos planes con las gasolineras que valen (las cerradas al pasar ya no están en `cands`), sin las de acceso imposible. */
  function replan() {
    const st = state;
    const make = list => {
      const fast = fastPlan(list, st.o);
      let cheap = cheapPlan(list, st.o);
      if (fast.gapKm <= cheap.gapKm && fast.net < cheap.net && fast.stops.length <= cheap.stops.length) cheap = fast;
      return { cheap, fast };
    };
    st.plans = make(st.cands.filter(s => !st.avoid.has(s.id)));
  }

  // ---------- Desvío real por carretera ----------
  function vertexAt(route, at) {                 // vértice de la ruta más próximo a ese km
    const pts = route.pts;
    let lo = 0, hi = pts.length - 1;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (pts[mid].at < at) lo = mid; else hi = mid; }
    return at - pts[lo].at < pts[hi].at - at ? pts[lo] : pts[hi];
  }
  /** Km y minutos de más por pasar por la gasolinera, comparando dos rutas reales entre los mismos puntos. */
  async function realDetour(st, x) {
    const route = st.routes[x.leg || 0];
    const a = vertexAt(route, Math.max(0, x.legAt - WINDOW_KM)), b = vertexAt(route, Math.min(route.km, x.legAt + WINDOW_KM));
    if (b.at - a.at < 0.5) return null;
    const [via, direct] = await Promise.all([fetchVia([a, x, b], false), fetchVia([a, b], false)]);
    return { km: Math.max(0, via.km - direct.km), min: Math.max(0, (via.seconds - direct.seconds) / 60) };
  }
  let loading = false;
  async function loadDetours() {
    const st = state;
    if (!st || loading) return;
    const todo = st.plans[mode].stops.filter(x => x.off >= 0.3 && !st.real.has(x.id));
    if (!todo.length) return;
    loading = true;
    try {
      for (const x of todo) {
        let d = null;
        try { d = await realDetour(st, x); } catch { /* sin servicio de rutas: se queda la estimación */ }
        if (state !== st) break;
        st.real.set(x.id, d);
        // Acceso solo por el otro sentido o rodeo enorme: esa gasolinera no vale para este viaje.
        if (d && d.km - x.detourKm > BAD_DETOUR_KM) st.avoid.add(x.id);
      }
    } finally { loading = false; }
    if (state !== st) return loadDetours();           // hay un viaje nuevo: se miden sus desvíos
    if (st.avoid.size && st.rounds < 3 && st.plans[mode].stops.some(x => st.avoid.has(x.id))) { st.rounds++; replan(); }
    render(); ctx.redraw();
  }

  // ---------- Resultado ----------
  const hm = sec => { const m = Math.round(sec / 60); return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`; };
  const stopsText = n => `${n} parada${n === 1 ? '' : 's'}`;

  /** Desvío total del plan: el real por carretera cuando ya se ha podido medir; si no, el estimado. */
  function detourText(p) {
    const off = p.stops.filter(x => x.off >= 0.3);
    const real = off.map(x => state.real.get(x.id));
    if (off.length && real.every(Boolean)) {
      const km = real.reduce((t, d) => t + d.km, 0), min = real.reduce((t, d) => t + d.min, 0);
      return km >= 0.5 || min >= 1 ? ` · ${num(km, 0)} km y unos ${Math.round(min)} min de desvío por carretera` : ' · casi sin desvío';
    }
    return p.detourKm >= 0.5 ? ` · unos ${num(p.detourKm, 0)} km de desvío en total` : ' · casi sin desvío';
  }

  function planSummary(p, other) {
    const { o, isGlp, level, cands } = state;
    const name = isGlp ? 'GLP' : 'gasolina';
    const petrol = isGlp && p.gapKm > 0.5
      ? `hay <b>${num(p.gapKm, 0)} km sin ninguna gasolinera con GLP ${state.hidden ? 'abierta ' : ''}a tu alcance</b>: ahí el coche pasará solo a gasolina${o.gapCostPerKm ? ` (≈ ${euros(p.gapKm * o.gapCostPerKm)})` : ''}` : '';
    let html;
    if (!p.stops.length && !p.gapKm) {
      html = `<b>No necesitas repostar.</b> Con el depósito ${LEVELS[level] || 'así'} tienes para unos ${Math.round(o.startKm)} km de ${name} y el viaje son ${Math.round(o.totalKm)} km${state.round ? ' entre ida y vuelta' : ''}${state.arrive ? `: llegas con ${ARRIVE[state.arrive] || 'lo que pedías'} o más` : ''}. ${mode === 'cheap'
        ? 'Si aun así quieres llenar por el camino, esta es la más barata de la ruta contando el desvío:'
        : 'Si aun así quieres llenar por el camino, esta es la más barata de las que están junto a la carretera:'}`;
    } else if (!p.stops.length && !cands.length) {
      html = state.hidden
        ? `<b>No hay gasolineras con ${name} abiertas junto a esta ruta a la hora en que pasas.</b> ${state.hidden === 1 ? 'Hay 1 que estará cerrada' : `Hay ${state.hidden} que estarán cerradas`}: prueba con otra hora de salida.`
        : `<b>No hay gasolineras con ${name} junto a esta ruta.</b>`;
    } else if (!p.stops.length) {
      html = isGlp
        ? `<b>Sin paradas posibles.</b> En esta ruta ${petrol}. Sal con el depósito más lleno si puedes.`
        : '<b>No hay gasolineras a tiro para este viaje.</b>';
    } else {
      const line = t => `<span class="t-line">${t}</span>`;
      html = `<span class="t-head"><b>${stopsText(p.stops.length)}</b> · pagas <b>${euros(p.paid)}</b></span>`
        + line(`${num(p.litres)} L de ${name} a ${priceText(p.paid / p.litres)} €/L de media${detourText(p)}`);
      if (petrol) html += line(`Ojo: ${petrol}.`);
      const diff = other.net - p.net;      // contando lo que sobra en el depósito al llegar
      if (mode === 'cheap' && diff > 0.05) html += line(`Ahorras <b class="good">${euros(diff)}</b> frente a la ruta más rápida.`);
      else if (mode === 'fast' && diff < -0.05) {
        const less = other.stops.length - p.stops.length;
        html += line(`Cuesta ${euros(-diff)} más que la más barata${less > 0 ? `, con ${stopsText(less)} menos` : other.detourKm - p.detourKm >= 1 ? `, con ${num(other.detourKm - p.detourKm, 0)} km menos de desvío` : ''}.`);
      } else if (other.stops.length && Math.abs(diff) <= 0.05) html += line('En este viaje, la más barata y la más rápida coinciden.');
    }
    return html;
  }

  /** Parada opcional cuando no hace falta repostar: así cada modo enseña siempre su gasolinera. */
  function optionalStop() {
    const usable = state.cands.filter(s => !state.avoid.has(s.id));
    const cands = usable.length ? usable : state.cands;
    if (!cands.length) return null;
    if (mode === 'cheap') return cands.reduce((m, s) => (s.rank < m.rank ? s : m));
    const near = cands.filter(s => s.off <= NEAR_KM);
    return near.length ? near.reduce((m, s) => (s.price < m.price ? s : m)) : cands.reduce((m, s) => (s.off < m.off ? s : m));
  }

  function stopRow(x, n) {
    const s = catalog.get(x.sid);
    if (!s) return '';
    const tank = tankFor(car(), state.fuel);
    const sub = n === '+' ? `<div class="t-do">Parada opcional · llenar ${tank} L costaría ${euros(tank * x.price)}</div>`
      : n ? `<div class="t-do">${x.full ? `<b>Llena el depósito</b> · unos ${num(x.litres, 0)} L` : `Echa al menos <b>${num(x.litres)} L</b>`} · ${euros(x.cost)}</div>`
      : '';
    const where = state.round ? (x.leg ? 'la vuelta' : 'la ida') : 'la ruta';
    const fuelCost = kms => euros(kms * state.o.cons / 100 * x.price);
    const rd = state.real.get(x.id);
    const detour = x.off < 0.3 ? 'Junto a la ruta'
      : rd ? `A ${num(x.off)} km de la ruta · desvío por carretera: ${num(rd.km, 0)} km y unos ${Math.round(rd.min)} min (≈ ${fuelCost(rd.km)})`
      : `A ${num(x.off)} km de la ruta · desviarte cuesta unos ${fuelCost(detourKm(x))}`;
    let pass = '';
    if (x.eta) {
      const os = openStatus(s.horario, new Date(x.eta), s.tz);
      const d = new Date(x.eta), hhmm = d.toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' });
      const day = d.toDateString() === new Date().toDateString() ? '' : ` del ${d.toLocaleDateString('es-ES', { weekday: 'long' })}`;
      const st = os.state === 'closed' ? `<span class="closed">${esc(os.label.replace(' ahora', ''))}: estará cerrada</span>`
        : x.shut ? `<span class="warn-t">${esc(os.label)}: vas muy justo</span>`
        : os.state === 'unknown' ? 'horario no claro, compruébalo'
        : `<span class="open">${esc(os.label.replace(' ahora', ''))}</span>`;
      pass = `<div class="ad">Pasas hacia las ${hhmm}${day} · ${st}</div>`;
    }
    return `<li class="t-stop" data-id="${x.sid}" tabindex="0">
      ${n ? `<span class="t-n">${n}</span>` : ''}
      <div class="t-main">
        <div class="nm">${esc(s.name)}</div>
        <div class="ad">Km ${Math.round(x.legAt)} de ${where} · ${esc(s.loc)} (${esc(s.prov)})</div>
        ${sub}
        ${pass}
        <div class="ad">${detour}${s.horario ? ` · ${esc(s.horario)}` : ''}</div>
      </div>
      <div class="price">${ctx.priceHTML(x.price)}<span class="u">€/L</span></div>
    </li>`;
  }

  /** El viaje en orden: salida, paradas y tramos con gasolina de la ida; llegada; y lo mismo a la vuelta. */
  function itinerary(p, opt) {
    const { legs, from, to, round, o, level, isGlp } = state;
    const short = l => esc(l.replace(/\s*\(.*\)$/, '').split(',')[0]);
    const legOf = at => (round && at >= legs[0].km ? 1 : 0);
    const legName = at => (round ? (legOf(at) ? ' de la vuelta' : ' de la ida') : '');
    const kmIn = at => Math.round(at - (legOf(at) ? legs[0].km : 0));
    const span = g => {
      const a = g.from, b = g.to - 0.01;
      return legOf(a) === legOf(b) ? `Del km ${kmIn(a)} al ${kmIn(b)}${legName(a)}` : `Del km ${kmIn(a)}${legName(a)} al ${kmIn(b)}${legName(b)}`;
    };
    const gapRow = g => `<li class="t-gap"><span class="t-n g" aria-hidden="true">!</span><div class="t-main">${isGlp
      ? `<div class="t-do"><b>Unos ${num(g.km, 0)} km con gasolina</b>${o.gapCostPerKm ? ` · ≈ ${euros(g.km * o.gapCostPerKm)}` : ''}</div><div class="ad">${span(g)} no hay ninguna gasolinera con GLP ${state.hidden ? 'abierta ' : ''}a tu alcance: el coche pasa solo a gasolina.</div>`
      : `<div class="t-do"><b>${num(g.km, 0)} km sin cubrir</b></div><div class="ad">${span(g)} no hay gasolineras a tiro. Sal con más combustible.</div>`}</div></li>`;
    const events = [
      ...p.stops.map((x, i) => ({ at: x.at, leg: x.leg, html: stopRow(x, i + 1) })),
      ...(opt ? [{ at: opt.at, leg: opt.leg, html: stopRow(opt, '+') }] : []),
      ...p.gaps.filter(g => g.km > 0.5).map(g => ({ at: g.from, leg: legOf(g.from), html: gapRow(g) })),
    ].sort((a, b) => a.at - b.at);
    const wp = (cls, title, sub) => `<li class="t-wp"><span class="t-end ${cls}" aria-hidden="true"></span><div class="t-main"><div class="t-do"><b>${title}</b></div>${sub ? `<div class="ad">${sub}</div>` : ''}</div></li>`;
    const head = (name, leg) => `<li class="t-leg"><b>${name}</b> · ${num(leg.km, 0)} km · ${hm(leg.seconds)}</li>`;
    const usable = Math.max(0, Math.round(Math.min(o.startKm, o.rangeKm) - o.reserveKm));
    // Con cuánto se llega: lo que sobra según el plan más el margen, sobre el depósito entero.
    const arrival = pl => {
      if (pl.leftKm === undefined || pl.gapKm > 0.5) return '';
      const km = pl.leftKm + o.reserveKm, part = km / o.rangeKm;
      const how = part >= 0.93 ? 'lleno' : part >= 0.7 ? 'a unos 3/4' : part >= 0.45 ? 'a la mitad más o menos' : part >= 0.2 ? 'a 1/4 más o menos' : 'casi vacío';
      const txt = `Llegas con el depósito ${how}: ${isGlp ? 'GLP' : 'gasolina'} para unos ${Math.round(km / 5) * 5} km`;
      const miss = state.arrive && pl.leftKm < o.arriveKm - 10;
      return miss ? `${txt}. No hay gasolineras más cerca del final para llegar con ${ARRIVE[state.arrive] || 'más'}.` : txt;
    };
    const start = wp('a', `Salida · ${short(from.label)}`, `Depósito ${LEVELS[level] || 'así'}: ${isGlp ? 'GLP' : 'gasolina'} para unos ${usable} km, más ${Math.round(o.reserveKm)} de margen`);
    return legs.map((leg, i) => [
      round ? head(i ? 'Vuelta' : 'Ida', leg) : '',
      i ? '' : start,
      ...events.filter(e => (e.leg || 0) === i).map(e => e.html),
      wp(round && i ? 'a' : 'b', `Llegada · ${short((i ? from : to).label)}`, round && !i ? 'Aquí das la vuelta' : arrival(p)),
    ].join('')).join('');
  }

  function render() {
    const el = $('t-result');
    if (!state) { el.innerHTML = ''; return; }
    const c = car();
    const { km, seconds, isGlp, medGlp, medGas, cands, plans, o, from, to, round } = state;
    const p = plans[mode], other = plans[mode === 'cheap' ? 'fast' : 'cheap'];
    const lGlp = km * c.glpCons / 100, lGas = km * c.gasCons / 100;
    const cell = (label, litres, med, cons) => med
      ? `<div class="cc"><span class="cl">${esc(label)}</span><b class="num">${euros(litres * med)}</b><small>${num(litres)} L a ${priceText(med)} €/L de media en la ruta · ${num(cons)} L/100 km</small></div>`
      : `<div class="cc"><span class="cl">${esc(label)}</span><b>—</b><small>sin gasolineras junto a la ruta</small></div>`;
    let verdict = '';
    if (medGlp && medGas) {
      const d = lGas * medGas - lGlp * medGlp;
      verdict = d > 0 ? `En este viaje, ir con GLP te ahorra <b>${euros(d)}</b> frente a la gasolina.` : `En este viaje la gasolina sale <b>${euros(-d)}</b> más barata que el GLP.`;
    }
    const opt = !p.stops.length && !p.gapKm ? optionalStop() : null;
    const short = l => esc(l.replace(/\s*\(.*\)$/, '').split(',')[0]);
    const gaps = !isGlp && p.gapKm > 0.5
      ? `<div class="warn"><strong>Tramo sin gasolineras</strong>No encontramos gasolineras para cubrir ${num(p.gapKm, 0)} km de la ruta. Sal con más combustible.</div>`
      : '';
    const pt = x => `${x.lat},${x.lon}`;
    const wp = [...p.stops.filter(x => !x.leg).map(pt), ...(round ? [pt(to)] : []), ...p.stops.filter(x => x.leg).map(pt)].join('|');
    const end = round ? from : to;
    const gmaps = `https://www.google.com/maps/dir/?api=1&origin=${from.lat},${from.lon}&destination=${end.lat},${end.lon}&travelmode=driving${wp ? `&waypoints=${encodeURIComponent(wp)}` : ''}`;
    const all = uniq(cands);
    const cheapest = [...all].sort((a, b) => a.price - b.price).slice(0, 8);

    el.innerHTML = `
      <div class="t-sum">
        <h3>${short(from.label)} ${round ? '⇄' : '→'} ${short(to.label)}${round ? ' · ida y vuelta' : ''}</h3>
        <p class="t-big"><b class="num">${num(km, 0)} km</b> · unas ${hm(seconds)} ${round ? 'al volante en total' : 'sin paradas'}</p>
        <p class="eyebrow">Gasto medio del viaje con tu ${esc(c.name)}</p>
        <div class="car-cmp">${cell('Con GLP', lGlp, medGlp, c.glpCons)}${cell(`Con ${fuelById(c.gasFuel).long}`, lGas, medGas, c.gasCons)}</div>
        ${verdict ? `<p class="car-verdict">${verdict}</p>` : ''}
      </div>
      <div class="t-plan">
        <p class="eyebrow">Dónde repostar ${isGlp ? 'GLP' : 'gasolina'}</p>
        <div class="seg t-mode" role="group" aria-label="Tipo de ruta">
          <button type="button" data-mode="cheap" aria-pressed="${mode === 'cheap'}">Más barata</button>
          <button type="button" data-mode="fast" aria-pressed="${mode === 'fast'}">Más rápida</button>
        </div>
        <p class="hint">${mode === 'cheap' ? 'Para en las gasolineras más baratas de la ruta, aunque haya que desviarse un poco.' : 'Las menos paradas posibles y pegadas a la carretera, cueste lo que cueste.'}</p>
        <p class="t-plan-sum" id="t-plan-sum">${planSummary(p, other)}</p>
        ${gaps}
        <ol class="t-stops t-itin" id="t-stops">${itinerary(p, opt)}</ol>
        <a class="btn primary" href="${esc(gmaps)}" target="_blank" rel="noopener">Abrir la ruta en Google Maps${p.stops.length ? ' con las paradas' : ''}</a>
      </div>
      ${cheapest.length ? `<details class="t-all"><summary>Las ${cheapest.length} más baratas de la ruta (${all.length} gasolineras con ${isGlp ? 'GLP' : 'gasolina'} a menos de ${isGlp ? GLP_CORRIDOR : GAS_CORRIDOR} km${state.hidden ? `; ${state.hidden === 1 ? 'no se muestra 1 que estará cerrada' : `no se muestran ${state.hidden} que estarán cerradas`} cuando pases` : ''})</summary><ol class="t-stops">${cheapest.map(x => stopRow(x, 0)).join('')}</ol></details>` : ''}
      <p class="src">${isGlp ? 'El plan no cuenta con la gasolina: si el GLP no llega, para antes. ' : ''}Donde pone «al menos», son los litros mínimos para llegar con unos ${Math.round(o.reserveKm)} km de margen; si prefieres llenar, mejor en la parada más barata. Consumo de «Mi coche» (${num(o.cons)} L/100 km): en autovía suele ser algo mayor. Ruta y tiempos de OSRM (OpenStreetMap), sin contar descansos ni atascos; el desvío de cada parada se mide por carretera en cuanto se puede. ${state.depart[1] || !round ? 'No' : 'A la ida no'} se muestran las gasolineras que estarán cerradas cuando pases, ni las que cierran en la media hora siguiente${round && !state.depart[1] ? ' (para la vuelta, indica cuándo vuelves)' : ''}. Los precios pueden cambiar antes de que llegues.</p>`;
    loadDetours();
  }

  $('t-result').addEventListener('click', e => {
    const b = e.target.closest('[data-mode]');
    if (b) {
      mode = b.dataset.mode;
      if (prefs.trip) { prefs.trip.mode = mode; savePrefs(); }
      render(); ctx.redraw();
      return;
    }
    const li = e.target.closest('.t-stop');
    if (li) ctx.openDetail(li.dataset.id);
  });
  $('t-result').addEventListener('keydown', e => {
    if (e.key !== 'Enter') return;
    const li = e.target.closest('.t-stop');
    if (li) ctx.openDetail(li.dataset.id);
  });

  // ---------- Mapa ----------
  function drawRoute(fit) {
    layer.clearLayers();
    if (!state) return;
    const line = L.polyline(state.coords, { color: '#1f56a8', weight: 5, opacity: .85, interactive: false }).addTo(layer);
    const dot = (p, cls) => L.marker([p.lat, p.lon], { icon: L.divIcon({ className: '', html: `<div class="t-end ${cls}"></div>`, iconSize: [16, 16], iconAnchor: [8, 8] }), interactive: false }).addTo(layer);
    dot(state.from, 'a'); dot(state.to, 'b');
    if (fit && visible) ctx.fit(line.getBounds());
    ctx.redraw();
  }

  /** Dibuja los pines del viaje en la capa de marcadores. Devuelve false si no hay viaje calculado. */
  function drawPins(markers, activeId) {
    if (!state) return false;
    const plan = state.plans[mode];
    const stopN = new Map();
    plan.stops.forEach((s, i) => stopN.set(s.sid, stopN.has(s.sid) ? `${stopN.get(s.sid)}·${i + 1}` : String(i + 1)));
    if (!plan.stops.length && !plan.gapKm) { const opt = optionalStop(); if (opt) stopN.set(opt.sid, '+'); }
    const cands = uniq(state.cands);
    const prices = cands.map(s => s.price).sort((a, b) => a - b);
    const q1 = prices[Math.floor(prices.length / 3)], q2 = prices[Math.floor(2 * prices.length / 3)];
    const tier = p => (prices.length < 3 || q1 === q2 ? 'mid' : p <= q1 ? 'cheap' : p < q2 ? 'mid' : 'dear');
    const placed = [];
    const fits = (s, force) => {
      const pt = map.latLngToContainerPoint([s.lat, s.lon]);
      const w = stopN.has(s.sid) ? 84 : 58;
      const box = { x: pt.x - w / 2, y: pt.y - 26, w, h: 26 };
      if (!force && placed.some(b => box.x < b.x + b.w && b.x < box.x + box.w && box.y < b.y + b.h && b.y < box.y + box.h)) return false;
      placed.push(box); return true;
    };
    const order = [...cands].sort((a, b) => (stopN.has(b.sid) - stopN.has(a.sid)) || a.price - b.price);
    for (const x of order) {
      const n = stopN.get(x.sid);
      if (!fits(x, !!n || x.sid === activeId)) continue;
      const html = `<div class="pin ${tier(x.price)} ${n ? 'stop' : ''} ${x.sid === activeId ? 'active' : ''}">${n ? `<b class="n">${n}</b>` : ''}<span>${priceText(x.price)}</span></div>`;
      L.marker([x.lat, x.lon], { icon: L.divIcon({ className: '', html, iconSize: null }), zIndexOffset: n ? 1500 : Math.round(1000 - x.price * 100), keyboard: false, title: catalog.get(x.sid)?.name || '' })
        .on('click', () => ctx.openDetail(x.sid)).addTo(markers);
    }
    return true;
  }

  function show(on) {
    visible = on;
    if (on) {
      fillFuelSelect();
      if (!places.from && !$('t-from').value) {
        const c = ctx.getCenter();
        if (!c.example) setPlace('from', { lat: c.lat, lon: c.lon, label: c.label.replace(/^./, ch => ch.toUpperCase()) });
      }
      layer.addTo(map);
      if (state) ctx.fit(L.polyline(state.coords).getBounds());
    } else {
      layer.remove();
    }
  }

  return { show, drawPins, hasTrip: () => !!state };
}
