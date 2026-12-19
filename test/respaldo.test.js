import { test } from 'node:test';
import assert from 'node:assert/strict';
import { priceColumns, madridTime, coordKey, excelRows, fromExcel, fromApi, checkResult } from '../scripts/respaldo.mjs';

test('reconoce las columnas de precio de la API y del Excel', () => {
  assert.deepEqual(priceColumns(['Precio Gases licuados del petróleo', 'Precio Gasolina 95 E5', 'Precio Gasoleo A']),
    { 17: 'Precio Gases licuados del petróleo', 1: 'Precio Gasolina 95 E5' });
  const excel = priceColumns(['Precio gasolina 95 E5', 'Precio gasolina 95 E5 Premium', 'Precio gases licuados del petróleo', 'Precio gasolina 98 E10']);
  assert.equal(excel[1], 'Precio gasolina 95 E5');
  assert.equal(excel[20], 'Precio gasolina 95 E5 Premium');
  assert.equal(excel[21], 'Precio gasolina 98 E10');
  assert.equal(excel[17], 'Precio gases licuados del petróleo');
});

test('la hora del Ministerio es hora de Madrid, en invierno y en verano', () => {
  assert.equal(new Date(madridTime('03/12/2026 15:00')).toISOString(), '2026-12-03T14:00:00.000Z');
  assert.equal(new Date(madridTime('15/07/2026 9:05:30')).toISOString(), '2026-07-15T07:05:30.000Z');
  assert.ok(Number.isNaN(madridTime('')));
});

test('las coordenadas casan con coma o con punto', () => {
  assert.equal(coordKey('39,211417', '-1,539167'), coordKey(39.211417, -1.539167));
});

const EXCEL = [
  ['Fecha:', '03/12/2026 15:00'],
  ['Descripción:', '…'],
  [],
  ['Provincia', 'Municipio', 'Localidad', 'Código postal', 'Dirección', 'Margen', 'Longitud', 'Latitud', 'Toma de datos',
    'Precio gasolina 95 E5', 'Precio gases licuados del petróleo', 'Rótulo', 'Horario'],
  ['ALBACETE', 'ALBACETE', 'ALBACETE', '02005', 'PASEO CUBA (LA), 36', 'D', '-1,859917', '39,005083', '', '1,449', '1,150', 'MOEVE', 'L-D: 06:00-22:00'],
  ['ALBACETE', 'ALATOZ', 'ALATOZ', '02152', 'CR CM-332, 46,4', 'I', '-1,346083', '39,100389', '', '1,619', '', 'REPSOL', 'L-D: 7:00-23:00'],
  ['CUENCA', 'X', 'X', '16000', 'NUEVA', 'D', '-2,1', '40,1', '', '1,5', '', 'NUEVA', ''],
];

test('el Excel del Geoportal se convierte al formato de la API con el número de cada gasolinera', () => {
  const excel = excelRows(EXCEL);
  assert.equal(excel.fecha, '03/12/2026 15:00');
  assert.equal(excel.rows.length, 3);
  const ids = {
    [coordKey('39,005083', '-1,859917')]: ['14123', '02', '54', 'Albacete'],
    [coordKey('39,100389', '-1,346083')]: ['999', '02', '12', 'Alatoz'],
  };
  const res = fromExcel(excel, ids);
  assert.equal(res.matched, 2);                     // la de Cuenca no tiene número: no se incluye
  assert.equal(res.byFuel[17].length, 1);
  assert.deepEqual(res.byFuel[17][0], {
    IDEESS: '14123', 'Rótulo': 'MOEVE', 'Dirección': 'PASEO CUBA (LA), 36', 'C.P.': '02005', Municipio: 'Albacete',
    Localidad: 'ALBACETE', Provincia: 'ALBACETE', IDProvincia: '02', IDMunicipio: '54', Latitud: '39,005083',
    'Longitud (WGS84)': '-1,859917', Horario: 'L-D: 06:00-22:00', PrecioProducto: '1,150',
  });
  assert.deepEqual(res.byFuel[1].map(e => e.IDEESS), ['14123', '999']);
});

test('un Excel con otro formato se rechaza en vez de publicar algo raro', () => {
  assert.throws(() => excelRows([['Hola']]), /cabecera/);
});

test('desde la API se sacan los precios por combustible y la tabla de números', () => {
  const res = fromApi({
    Fecha: '03/12/2026 15:12:30',
    ListaEESSPrecio: [{
      IDEESS: '1', 'Rótulo': 'A', 'Dirección': 'B', 'C.P.': '1', Municipio: 'M', Localidad: 'L', Provincia: 'P',
      IDProvincia: '02', IDMunicipio: '54', Latitud: '39,1', 'Longitud (WGS84)': '-1,2', Horario: 'L-D: 24H',
      'Precio Gases licuados del petróleo': '0,999', 'Precio Gasolina 95 E5': '', 'Precio Gasolina 98 E5': '1,6',
    }],
  });
  assert.deepEqual(res.byFuel[17].map(e => e.PrecioProducto), ['0,999']);
  assert.equal(res.byFuel[1].length, 0);
  assert.equal(res.byFuel[3].length, 1);
  assert.deepEqual(res.ids[coordKey('39,1', '-1,2')], ['1', '02', '54', 'M']);
});

test('una respuesta «OK» sin gasolineras no vale como copia', () => {
  assert.throws(() => checkResult(fromApi({ Fecha: '19/12/2026 12:33:57', ListaEESSPrecio: [] })), /sin precios/);
});
