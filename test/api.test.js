import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadFuel } from '../src/api.js';

const json = o => new Response(JSON.stringify(o));
const EMPTY = { ResultadoConsulta: 'OK', ListaEESSPrecio: [] };
const BACKUP = {
  Fecha: '19/12/2026 08:00', Hora: 1797663600000, ResultadoConsulta: 'OK',
  ListaEESSPrecio: [{ IDEESS: '1', 'Rótulo': 'A', Latitud: '39,1', 'Longitud (WGS84)': '-0,3', PrecioProducto: '0,999' }],
};
const serve = backup => async url => (String(url).includes('respaldo/') ? (backup ? json(backup) : new Response('', { status: 404 })) : json(EMPTY));

test('si el Ministerio responde «OK» sin precios, se usa la copia de respaldo', async t => {
  t.mock.method(globalThis, 'fetch', serve(BACKUP));
  const r = await loadFuel('17', { force: true });
  assert.equal(r.backup, true);
  assert.equal(r.prices.get('1'), 0.999);
});

test('sin copia ni precios guardados, una respuesta vacía es un error', async t => {
  t.mock.method(globalThis, 'fetch', serve(null));
  await assert.rejects(loadFuel('1', { force: true }), /sin ningún precio/);
});
