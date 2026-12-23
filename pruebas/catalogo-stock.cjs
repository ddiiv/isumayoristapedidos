/*
 * El catálogo del mayorista no mira el stock (en 0 se ofrece igual: puede haber en depósito o feria):
 * sólo saca lo pausado a mano en Stocker. El importador de la tienda (?propias=1) ve todo.
 *
 * Uso: node pruebas/catalogo-stock.cjs   (base descartable en un directorio temporal)
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'isuwaya-datos-'));

const express = require('express');
const { db } = require('../src/db');
const publicas = require('../src/rutas/publicas');

let ok = 0, ko = 0;
const chk = (t, e, o) => {
  const a = JSON.stringify(e), b = JSON.stringify(o);
  if (a === b) { console.log(`  \x1b[32m✓\x1b[0m ${t}`); ok++; } else { console.log(`  \x1b[31m✗\x1b[0m ${t}\n      esperado ${a}\n      obtuvo   ${b}`); ko++; }
};

(async () => {
  db.prepare(`INSERT INTO productos (sku_agrupador, titulo, precio, visible) VALUES ('ISUSTK', 'Remera stock', 10000, 1)`).run();
  const p = db.prepare(`SELECT id FROM productos WHERE sku_agrupador = 'ISUSTK'`).get().id;
  db.prepare(`INSERT INTO colores (nombre, hex, orden) VALUES ('Negro', '#000000', 1)`).run();
  const c = db.prepare(`SELECT id FROM colores WHERE nombre = 'Negro'`).get().id;
  for (const [i, n] of ['S', 'M', 'L'].entries()) db.prepare(`INSERT INTO talles (nombre, orden, grupo) VALUES (?, ?, 'adulto')`).run(n, i + 1);
  const talle = (n) => db.prepare(`SELECT id FROM talles WHERE nombre = ?`).get(n).id;
  const ins = db.prepare(`INSERT INTO variantes (producto_id, sku, color, talle, orden_talle, precio, color_id, talle_id, stock, pausado) VALUES (?, ?, 'negro', ?, 1, 10000, ?, ?, ?, ?)`);
  ins.run(p, 'ISUSTK-NEG-S', 's', c, talle('S'), 5, 0);
  ins.run(p, 'ISUSTK-NEG-M', 'm', c, talle('M'), 0, 0);   // sin stock pero NO pausada: se ofrece
  ins.run(p, 'ISUSTK-NEG-L', 'l', c, talle('L'), 3, 1);   // con stock pero pausada: no se ofrece

  const app = express(); app.use('/api', publicas);
  const srv = app.listen(0);
  const base = `http://127.0.0.1:${srv.address().port}/api/catalogo`;
  const skus = async (q = '') => ((await (await fetch(base + q)).json()).productos.find((x) => x.sku === 'ISUSTK')?.combinaciones || []).map((x) => x.sku);

  chk('en 0 se ofrece igual; la pausada no', ['ISUSTK-NEG-S', 'ISUSTK-NEG-M'], await skus());
  chk('el importador de la tienda ve las tres', ['ISUSTK-NEG-S', 'ISUSTK-NEG-M', 'ISUSTK-NEG-L'], await skus('?propias=1'));
  db.prepare(`UPDATE variantes SET stock = 0`).run();
  chk('todo en 0 sin pausar: se ofrece igual', ['ISUSTK-NEG-S', 'ISUSTK-NEG-M'], await skus());
  db.prepare(`UPDATE variantes SET pausado = 1`).run();
  chk('todo pausado: el producto no se ofrece', [], await skus());

  srv.close();
  console.log(`\nPasaron: ${ok}   Fallaron: ${ko}`);
  process.exit(ko ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
