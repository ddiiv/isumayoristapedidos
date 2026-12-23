/*
 * Pruebas de lo que ISUWAYA le manda a STOCKER.
 *
 * Contra un STOCKER de mentira (pruebas/stocker-de-prueba.cjs) y con una base
 * propia en una carpeta temporal: no toca datos/ ni necesita el servidor.
 *
 * Lo que se prueba es lo que puede salir mal de verdad: que las líneas viajen
 * con el SKU de VARIANTE —que es por donde descuenta STOCKER, y el pedido
 * guarda el del producto padre—, que cada campo respete el largo de su columna,
 * y que un STOCKER caído no pierda un pedido.
 *
 * Uso: node pruebas/stocker.cjs
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const PUERTO = 4599;
const CARPETA = fs.mkdtempSync(path.join(os.tmpdir(), 'isuwaya-stocker-'));

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'isuwaya-datos-'));
process.env.STOCKER_URL = `http://127.0.0.1:${PUERTO}`;
process.env.STOCKER_TOKEN = 'token-de-prueba';
process.env.STOCKER_NEGOCIO = '7';
process.env.STOCKER_CADA_MS = '3600000';   // el repartidor automático no corre durante la prueba

const { db, registrarEstado } = require('../src/db');
const stocker = require('../src/stocker');

let ok = 0, ko = 0;
const chk = (t, esperado, obtenido) => {
  const a = JSON.stringify(esperado), b = JSON.stringify(obtenido);
  if (a === b) { console.log(`  \x1b[32m✓\x1b[0m ${t}`); ok++; }
  else { console.log(`  \x1b[31m✗\x1b[0m ${t}\n      esperado ${a}\n      obtuvo   ${b}`); ko++; }
};
const tit = (t) => console.log(`\n\x1b[1m${t}\x1b[0m`);
const esperar = (ms) => new Promise((r) => setTimeout(r, ms));
const recibidos = () => fs.readdirSync(CARPETA).sort()
  .map((f) => JSON.parse(fs.readFileSync(path.join(CARPETA, f), 'utf8')).cuerpo);

// ── Un catálogo mínimo y un pedido, como los guarda la tienda ─────
function armarDatos() {
  db.prepare(`INSERT INTO productos (sku_agrupador, titulo, precio) VALUES ('ISUPRU', 'Remera de prueba', 10000)`).run();
  const producto = db.prepare(`SELECT id FROM productos WHERE sku_agrupador = 'ISUPRU'`).get().id;
  db.prepare(`INSERT INTO colores (nombre, hex, orden) VALUES ('Negro', '#000000', 1)`).run();
  const color = db.prepare(`SELECT id FROM colores WHERE nombre = 'Negro'`).get().id;
  db.prepare(`INSERT INTO talles (nombre, orden, grupo) VALUES ('M', 2, 'adulto')`).run();
  const talle = db.prepare(`SELECT id FROM talles WHERE nombre = 'M'`).get().id;
  db.prepare(`INSERT INTO variantes (producto_id, sku, color, talle, orden_talle, precio, color_id, talle_id)
              VALUES (?, 'ISUPRU-NEG-M', 'negro', 'm', 2, 9500, ?, ?)`).run(producto, color, talle);

  const cliente = {
    nombre: 'Boutique Ñandú S.R.L.', cuit: '27-30456789-4', telefono: '11 5555-1234',
    email: 'compras@nandu.test', provincia: 'Córdoba', ciudad: 'Villa Carlos Paz',
    codigoPostal: '5152', direccion: 'Av. San Martín 1847', entreCalles: 'Belgrano y Rivadavia',
    formaEnvio: 'Expreso Cruz del Sur, que retira en el depósito los martes',
  };
  const items = [{
    skuAgrupador: 'ISUPRU', titulo: 'Remera de prueba', categoria: 'Remeras', precio: 10000,
    curvas: 0, unidades: 3, subtotal: 28500,
    detalle: [{ color: 'Negro', talles: [{ talle: 'M', cantidad: 3 }] }],
  }];
  db.prepare(`INSERT INTO pedidos (numero, cliente, items, total, unidades, estado, creado_en)
              VALUES ('ISU-000777', ?, ?, 28500, 3, 'pendiente', ?)`)
    .run(JSON.stringify(cliente), JSON.stringify(items), new Date().toISOString());
  return db.prepare(`SELECT * FROM pedidos WHERE numero = 'ISU-000777'`).get();
}

(async () => {
  const falso = spawn(process.execPath, [path.join(__dirname, 'stocker-de-prueba.cjs'), String(PUERTO), CARPETA], {
    env: { ...process.env, TOKEN: 'token-de-prueba' }, stdio: 'ignore',
  });
  await esperar(600);
  const pedido = armarDatos();

  tit('1. EL ALTA LLEGA CON LO QUE STOCKER NECESITA');
  stocker.anotar(pedido, 'alta');
  chk('queda anotado para mandar', 'pendiente',
    db.prepare(`SELECT stocker_estado FROM pedidos WHERE id = ?`).get(pedido.id).stocker_estado);
  const r1 = await stocker.procesarCola();
  chk('se manda', { mandados: 1, fallados: 0, apagado: false }, r1);
  chk('y el pedido queda como enviado a STOCKER', 'enviado',
    db.prepare(`SELECT stocker_estado FROM pedidos WHERE id = ?`).get(pedido.id).stocker_estado);

  const [alta] = recibidos();
  chk('con el negocio y la plataforma', [7, 'isuwaya', 'alta'], [alta.negocioId, alta.plataforma, alta.evento]);
  chk('el número de pedido es el externo', 'ISU-000777', alta.pedidoExterno);
  chk('el total y las unidades', [28500, 3], [alta.total, alta.unidades]);

  /*
   * Lo que de verdad importa: el pedido guarda "Negro / M" y el SKU del producto
   * padre; STOCKER descuenta por SKU de variante. Si esta traducción falla, el
   * stock se descuenta de otra cosa o no se descuenta.
   */
  chk('la línea viaja con el SKU de VARIANTE', ['ISUPRU-NEG-M', 3], [alta.items[0].sku, alta.items[0].cantidad]);
  chk('con el precio de la variante, no el del padre', 9500, alta.items[0].precioUnitario);
  chk('y con color y talle para el depósito', ['Negro', 'M'], [alta.items[0].color, alta.items[0].talle]);

  tit('2. LOS DATOS DEL CLIENTE, CON EL LARGO DE CADA COLUMNA');
  chk('el comprador del pedido de plataforma', ['Boutique Ñandú S.R.L.', '27304567894', 'compras@nandu.test'],
    [alta.comprador.nombre, alta.comprador.documento, alta.comprador.email]);
  chk('el documento va sólo con números, como lo guarda Stocker', true, /^\d+$/.test(alta.comprador.documento));
  chk('la ficha de cliente va aparte y como mayorista', 'mayorista', alta.cliente.tipo);
  chk('con CUIT, teléfono y dirección armada', true,
    alta.cliente.cuit === '27-30456789-4'
    && alta.cliente.telefono === '11 5555-1234'
    && alta.cliente.direccion.includes('Villa Carlos Paz')
    && alta.cliente.direccion.includes('(5152)'));
  chk('ningún campo se pasa del largo de su columna', true,
    alta.cliente.nombre.length <= 100 && alta.comprador.nombre.length <= 150
    && alta.cliente.telefono.length <= 30 && alta.cliente.direccion.length <= 255
    && alta.comprador.documento.length <= 20 && alta.pedidoExterno.length <= 60);
  chk('y el envío viaja entero, con su forma', true,
    alta.envio.forma.startsWith('Expreso Cruz del Sur') && alta.envio.codigoPostal === '5152');

  tit('3. LA FORMA DE PAGO VIAJA AL CONFIRMAR');
  db.prepare(`UPDATE pedidos SET estado = 'confirmado', pago_forma = 'Transferencia', pago_condicion = 'contado' WHERE id = ?`)
    .run(pedido.id);
  stocker.anotar(db.prepare('SELECT * FROM pedidos WHERE id = ?').get(pedido.id), 'confirmado');
  await stocker.procesarCola();
  const confirmado = recibidos().at(-1);
  chk('el evento es el de confirmación', 'confirmado', confirmado.evento);
  chk('con la forma y la condición de pago', ['Transferencia', 'contado'],
    [confirmado.pago.forma, confirmado.pago.condicion]);
  chk('y con la secuencia más alta que la del alta', true, confirmado.secuencia > alta.secuencia);

  tit('4. UN STOCKER CAÍDO NO PIERDE UN PEDIDO');
  falso.kill();
  await esperar(300);
  db.prepare(`UPDATE pedidos SET estado = 'enviado' WHERE id = ?`).run(pedido.id);
  stocker.anotar(db.prepare('SELECT * FROM pedidos WHERE id = ?').get(pedido.id), 'enviado');
  const r2 = await stocker.procesarCola();
  chk('el envío falla', { mandados: 0, fallados: 1, apagado: false }, r2);
  const enCola = db.prepare(`SELECT * FROM stocker_cola WHERE evento = 'enviado'`).get();
  chk('pero queda en la cola para reintentar', ['pendiente', 1], [enCola.estado, enCola.intentos]);
  chk('con su próximo intento agendado más adelante', true, enCola.proximo_en > new Date().toISOString());
  chk('y el pedido avisa que está pendiente de sincronizar', 'pendiente',
    db.prepare(`SELECT stocker_estado FROM pedidos WHERE id = ?`).get(pedido.id).stocker_estado);

  const revive = spawn(process.execPath, [path.join(__dirname, 'stocker-de-prueba.cjs'), String(PUERTO), CARPETA], {
    env: { ...process.env, TOKEN: 'token-de-prueba' }, stdio: 'ignore',
  });
  await esperar(600);
  stocker.reintentar('ISU-000777');
  await stocker.procesarCola();
  const despacho = recibidos().at(-1);
  chk('cuando STOCKER vuelve, el despacho llega', 'enviado', despacho.evento);
  chk('con el pedido entero, no sólo el cambio', true,
    despacho.items.length === 1 && despacho.cliente.nombre === 'Boutique Ñandú S.R.L.');

  tit('5. UN CUERPO QUE STOCKER RECHAZA NO SE REINTENTA PARA SIEMPRE');
  revive.kill();
  await esperar(300);
  const rechazador = spawn(process.execPath, [path.join(__dirname, 'stocker-de-prueba.cjs'), String(PUERTO), CARPETA], {
    env: { ...process.env, TOKEN: 'token-de-prueba', FALLAR: '400' }, stdio: 'ignore',
  });
  await esperar(600);
  db.prepare(`UPDATE pedidos SET estado = 'entregado' WHERE id = ?`).run(pedido.id);
  stocker.anotar(db.prepare('SELECT * FROM pedidos WHERE id = ?').get(pedido.id), 'entregado');
  await stocker.procesarCola();
  const rechazado = db.prepare(`SELECT * FROM stocker_cola WHERE evento = 'entregado'`).get();
  chk('un 400 queda en error, no reintentando', 'error', rechazado.estado);
  chk('y dice por qué', true, String(rechazado.ultimo_error).startsWith('400'));
  chk('el panel lo ve como error', 'error',
    db.prepare(`SELECT stocker_estado FROM pedidos WHERE id = ?`).get(pedido.id).stocker_estado);
  chk('y se puede volver a poner en la fila', 1, stocker.reintentar('ISU-000777'));
  rechazador.kill();

  tit('5b. EL 404 VIENE CON LA PISTA DE POR QUÉ');
  /*
   * La ruta de STOCKER cuelga de /api y la dirección configurada casi siempre
   * se pone sin él: es el primer error que aparece al conectar esto. El panel
   * lo dice en vez de dejar a alguien media hora mirando logs.
   */
  const cuatrocientosCuatro = spawn(process.execPath, [path.join(__dirname, 'stocker-de-prueba.cjs'), String(PUERTO), CARPETA], {
    env: { ...process.env, TOKEN: 'token-de-prueba', FALLAR: '404' }, stdio: 'ignore',
  });
  await esperar(600);
  db.prepare(`UPDATE pedidos SET estado = 'cancelado' WHERE id = ?`).run(pedido.id);
  stocker.anotar(db.prepare('SELECT * FROM pedidos WHERE id = ?').get(pedido.id), 'cancelado');
  await stocker.procesarCola();
  chk('la pista habla del /api', true, /\/api/.test(stocker.estadoPublico().pista || ''));
  chk('y no dice a dónde se manda', false, (stocker.estadoPublico().pista || '').includes(String(PUERTO)));
  cuatrocientosCuatro.kill();
  await esperar(200);

  tit('6. NI LA DIRECCIÓN DE STOCKER NI EL NEGOCIO SALEN DEL SERVIDOR');
  /*
   * El panel se abre desde cualquier computadora y termina en capturas de
   * pantalla. La dirección del backend de STOCKER y el número de negocio son el
   * mapa para golpearle la puerta a un servicio que justamente no tiene dominio
   * público: no pueden viajar al navegador, ni siquiera dentro de un error.
   */
  const publico = stocker.estadoPublico();
  const comoTexto = JSON.stringify(publico);
  chk('el estado dice si está configurado', true, publico.configurado);
  chk('pero no lleva la dirección', [false, false],
    [Object.hasOwn(publico, 'destino'), comoTexto.includes(String(PUERTO))]);
  chk('ni el número de negocio', [false, false],
    [Object.hasOwn(publico, 'negocio'), comoTexto.includes('"negocioId"')]);
  chk('ni el token', false, comoTexto.includes('token-de-prueba'));

  chk('una dirección adentro de un error se reemplaza', 'request to STOCKER failed',
    stocker.sinDireccion('request to http://127.0.0.1:4599/integraciones/isuwaya/pedidos failed'));
  chk('y el host suelto también', 'ENOTFOUND STOCKER', stocker.sinDireccion('ENOTFOUND 127.0.0.1'));
  chk('el error guardado del 400 no tiene dirección', false,
    String(db.prepare(`SELECT ultimo_error FROM stocker_cola WHERE evento = 'entregado'`).get().ultimo_error)
      .includes(String(PUERTO)));

  tit('7. LA VUELTA: QUÉ HIZO STOCKER CON CADA PEDIDO');
  // Las secciones anteriores probaron caídas y se quedaron sin servidor.
  const queContesta = spawn(process.execPath, [path.join(__dirname, 'stocker-de-prueba.cjs'), String(PUERTO), CARPETA], {
    env: { ...process.env, TOKEN: 'token-de-prueba' }, stdio: 'ignore',
  });
  await esperar(600);
  /*
   * STOCKER no avisa: se le pregunta. Si este lado se cae no se pierde nada,
   * porque el cursor queda guardado y al volver se pregunta desde ahí.
   */
  const nuevoPedido = (numero, estado = 'pendiente') => {
    const cliente = JSON.parse(db.prepare(`SELECT cliente FROM pedidos WHERE numero = 'ISU-000777'`).get().cliente);
    const items = db.prepare(`SELECT items FROM pedidos WHERE numero = 'ISU-000777'`).get().items;
    db.prepare(`INSERT INTO pedidos (numero, cliente, items, total, unidades, estado, creado_en)
                VALUES (?, ?, ?, 28500, 3, ?, ?)`)
      .run(numero, JSON.stringify(cliente), items, estado, new Date().toISOString());
    return db.prepare('SELECT * FROM pedidos WHERE numero = ?').get(numero);
  };
  const escribirResoluciones = (cuerpo) => fs.writeFileSync(
    path.join(CARPETA, '_resoluciones.json'), JSON.stringify(cuerpo),
  );
  const estadoDe = (numero) => db.prepare('SELECT * FROM pedidos WHERE numero = ?').get(numero);

  nuevoPedido('ISU-000800');
  nuevoPedido('ISU-000801');
  nuevoPedido('ISU-000802', 'enviado');
  escribirResoluciones({
    resoluciones: [
      {
        pedidoExterno: 'ISU-000800', estado: 'aceptada', motivo: null,
        revisadoEn: '2026-09-22T12:00:00.000Z',
        venta: { numero: 'V-2026-09-000123', total: 28500, condicionPago: 'cuenta_corriente', estado: 'pendiente' },
      },
      {
        pedidoExterno: 'ISU-000801', estado: 'rechazada',
        motivo: 'No hay tela para esa curva hasta el mes que viene.',
        revisadoEn: '2026-09-22T12:05:00.000Z', venta: null,
      },
    ],
    hasta: '2026-09-22T12:05:00.000Z',
  });

  const vuelta = await stocker.traerResoluciones();
  chk('se aplican las dos resoluciones', 2, vuelta.aplicadas);
  chk('el aceptado queda confirmado y con su número de venta',
    ['confirmado', 'V-2026-09-000123'],
    [estadoDe('ISU-000800').estado, estadoDe('ISU-000800').stocker_venta]);
  chk('el rechazado queda cancelado', 'cancelado', estadoDe('ISU-000801').estado);
  chk('y el motivo le queda al cliente en el seguimiento', true,
    String(db.prepare(`SELECT nota FROM pedido_estados WHERE pedido_id = ? ORDER BY id DESC`)
      .get(estadoDe('ISU-000801').id).nota).includes('tela'));
  chk('la condición de pago se cuenta en la nota', true,
    String(db.prepare(`SELECT nota FROM pedido_estados WHERE pedido_id = ? ORDER BY id DESC`)
      .get(estadoDe('ISU-000800').id).nota).toLowerCase().includes('cuenta corriente'));

  /*
   * La misma resolución vuelve en cada vuelta hasta que el cursor avanza, y
   * mientras tanto el pedido sigue su vida acá: el panel lo rearma porque
   * faltó una talle y queda "modificado". Sin la marca de que ya se aplicó, la
   * resolución vieja lo devolvería a "confirmado" y borraría el rearmado.
   */
  registrarEstado(estadoDe('ISU-000800').id, 'modificado', { nota: 'Rearmado: no había M' });
  await stocker.traerResoluciones();
  chk('una resolución ya aplicada no pisa lo que pasó después', 'modificado',
    estadoDe('ISU-000800').estado);

  chk('el cursor viaja en la segunda pregunta', true,
    fs.readFileSync(path.join(CARPETA, '_gets.log'), 'utf8').split('\n')
      .filter(Boolean).at(-1).includes('desde=2026-09-22T12%3A05'));

  /*
   * Un pedido que acá ya salió no vuelve atrás porque STOCKER lo rechace: la
   * mercadería está en el camión. Queda anotado y alguien lo mira.
   */
  escribirResoluciones({
    resoluciones: [{
      pedidoExterno: 'ISU-000802', estado: 'rechazada', motivo: 'Tarde',
      revisadoEn: '2026-09-22T13:00:00.000Z', venta: null,
    }],
    hasta: '2026-09-22T13:00:00.000Z',
  });
  await stocker.traerResoluciones();
  chk('lo que ya salió no vuelve atrás', 'enviado', estadoDe('ISU-000802').estado);
  chk('pero queda anotado que STOCKER lo resolvió', true,
    Boolean(estadoDe('ISU-000802').stocker_resuelto_en));

  tit('8. LOS PRECIOS LOS MANDA STOCKER');
  /*
   * El catálogo de acá salió de una exportación: sin esto, se cambia el precio
   * allá y el cliente sigue armando el pedido con el viejo.
   */
  fs.writeFileSync(path.join(CARPETA, '_precios.json'), JSON.stringify({
    precios: [
      { sku: 'ISUPRU-NEG-M', skuAgrupador: 'ISUPRU', precio: 11800, precioMinorista: 15000, activo: true },
      { sku: 'NO-ESTA-ACA', skuAgrupador: 'OTRO', precio: 5000, activo: true },
    ],
    generadoEn: '2026-09-22T14:00:00.000Z',
  }));

  const sync = await stocker.sincronizarPrecios();
  chk('el precio de la variante se actualiza', 11800,
    db.prepare(`SELECT precio FROM variantes WHERE sku = 'ISUPRU-NEG-M'`).get().precio);
  chk('un SKU que no está en el catálogo de acá no rompe', [1, 1, 2],
    [sync.actualizados, sync.sinCatalogo, sync.recibidos]);

  const sinCambios = await stocker.sincronizarPrecios();
  chk('correrlo de nuevo no reescribe lo que ya está igual', 0, sinCambios.actualizados);
  chk('y el cursor de precios queda guardado', true,
    fs.readFileSync(path.join(CARPETA, '_gets.log'), 'utf8').includes('precios?desde=2026-09-22T14%3A00'));

  tit('9. EL STOCK DEL LOCAL QUE DESPACHA');
  /*
   * Una copia para mirar mientras se revisa un pedido, no la verdad: la verdad
   * vive en STOCKER. Lo que importa acá es que un cero llegue como cero, que un
   * SKU de otro catálogo no rompa nada, y que cambiar de local no deje números
   * de un depósito en la pantalla de otro.
   */
  chk('sin local elegido no se pide nada', true, (await stocker.sincronizarStock()).apagado);

  fs.writeFileSync(path.join(CARPETA, '_locales.json'), JSON.stringify({
    locales: [{ id: 3, nombre: 'Depósito Centro' }, { id: 4, nombre: 'Local Nueva Córdoba' }],
  }));
  chk('los locales salen de STOCKER', ['Depósito Centro', 'Local Nueva Córdoba'],
    (await stocker.localesDeStocker()).locales.map((l) => l.nombre));

  fs.writeFileSync(path.join(CARPETA, '_stock.json'), JSON.stringify({
    local: { id: 3, nombre: 'Depósito Centro' },
    stock: [
      { sku: 'ISUPRU-NEG-M', cantidad: 12 },
      { sku: 'NO-ESTA-ACA', cantidad: 7 },
    ],
    generadoEn: '2026-10-11T18:00:00.000Z',
  }));

  stocker.elegirLocal({ id: 3, nombre: 'Depósito Centro' });
  chk('el local elegido queda guardado', { id: 3, nombre: 'Depósito Centro' }, stocker.localElegido());

  const traido = await stocker.sincronizarStock();
  chk('el stock de la variante queda guardado', 12,
    db.prepare("SELECT stock FROM variantes WHERE sku = 'ISUPRU-NEG-M'").get().stock);
  chk('y un SKU que no está en el catálogo de acá no rompe', [1, 1, 2],
    [traido.aplicados, traido.sinCatalogo, traido.recibidos]);

  // Un cero es un dato: la variante se quedó sin nada, y hay que verlo.
  fs.writeFileSync(path.join(CARPETA, '_stock.json'), JSON.stringify({
    stock: [{ sku: 'ISUPRU-NEG-M', cantidad: 0 }],
    generadoEn: '2026-10-11T19:00:00.000Z',
  }));
  await stocker.sincronizarStock();
  chk('un cero llega como cero, no como sin dato', 0,
    db.prepare("SELECT stock FROM variantes WHERE sku = 'ISUPRU-NEG-M'").get().stock);
  chk('y el cursor del stock viaja con el local', true,
    fs.readFileSync(path.join(CARPETA, '_gets.log'), 'utf8')
      .includes('stock?local=3&desde=2026-10-11T18%3A00'));

  // Las pausadas a mano llegan aparte y no dependen del stock: un cero NO las pausa.
  const pausada = () => db.prepare("SELECT pausado FROM variantes WHERE sku = 'ISUPRU-NEG-M'").get().pausado;
  fs.writeFileSync(path.join(CARPETA, '_stock.json'), JSON.stringify({
    stock: [{ sku: 'ISUPRU-NEG-M', cantidad: 0 }], pausados: [], generadoEn: '2026-10-11T19:30:00.000Z',
  }));
  await stocker.sincronizarStock();
  chk('en 0 pero sin pausar: no queda pausada', 0, pausada());
  fs.writeFileSync(path.join(CARPETA, '_stock.json'), JSON.stringify({
    stock: [{ sku: 'ISUPRU-NEG-M', cantidad: 9 }], pausados: ['ISUPRU-NEG-M'], generadoEn: '2026-10-11T19:40:00.000Z',
  }));
  await stocker.sincronizarStock();
  chk('con stock pero pausada en Stocker: queda pausada', 1, pausada());
  fs.writeFileSync(path.join(CARPETA, '_stock.json'), JSON.stringify({
    stock: [{ sku: 'ISUPRU-NEG-M', cantidad: 9 }], generadoEn: '2026-10-11T19:45:00.000Z',
  }));
  await stocker.sincronizarStock();
  chk('una respuesta sin la lista (Stocker viejo) no toca la pausa', 1, pausada());
  fs.writeFileSync(path.join(CARPETA, '_stock.json'), JSON.stringify({
    stock: [{ sku: 'ISUPRU-NEG-M', cantidad: 9 }], pausados: [], generadoEn: '2026-10-11T19:50:00.000Z',
  }));
  await stocker.sincronizarStock();
  chk('reactivada en Stocker: vuelve a ofrecerse', 0, pausada());

  // La pausa llega sola y sin local elegido: no depende del stock de ningún depósito.
  stocker.elegirLocal(null);
  fs.writeFileSync(path.join(CARPETA, '_pausados.json'), JSON.stringify({ pausados: ['ISUPRU-NEG-M'] }));
  chk('sin local, la pausa igual llega', [true, 1], [(await stocker.sincronizarPausados()).aplicado, pausada()]);
  fs.writeFileSync(path.join(CARPETA, '_pausados.json'), JSON.stringify({ generadoEn: 'x' }));
  await stocker.sincronizarPausados();
  chk('una respuesta sin la lista no toca la pausa', 1, pausada());
  fs.writeFileSync(path.join(CARPETA, '_pausados.json'), JSON.stringify({ pausados: [] }));
  await stocker.sincronizarPausados();
  chk('reactivada en Stocker: la marca sale en la siguiente vuelta, sin local', 0, pausada());
  chk('y el stock sigue apagado sin local', true, (await stocker.sincronizarStock()).apagado);
  fs.writeFileSync(path.join(CARPETA, '_pausados.json'), JSON.stringify({ pausados: 'ISUPRU-NEG-M' }));
  await stocker.sincronizarPausados();
  chk('algo que no es una lista no pausa nada', 0, pausada());

  // Cambiar de local borra lo que había: eran números de otro depósito.
  stocker.elegirLocal({ id: 4, nombre: 'Local Nueva Córdoba' });
  chk('cambiar de local borra el stock que había', null,
    db.prepare("SELECT stock FROM variantes WHERE sku = 'ISUPRU-NEG-M'").get().stock);
  await stocker.sincronizarStock();
  chk('y se pide todo de nuevo, sin cursor', true,
    fs.readFileSync(path.join(CARPETA, '_gets.log'), 'utf8').includes('stock?local=4\n'));

  // Lo que no es un entero de cero para arriba no se guarda ni se inventa.
  fs.writeFileSync(path.join(CARPETA, '_stock.json'), JSON.stringify({
    stock: [{ sku: 'ISUPRU-NEG-M', cantidad: -3 }, { sku: 'ISUPRU-NEG-M', cantidad: 'muchas' }],
    generadoEn: '2026-10-11T20:00:00.000Z',
  }));
  const basura = await stocker.sincronizarStock();
  chk('una cantidad imposible se descarta sin romper', [0, 0, 2],
    [basura.aplicados, basura.sinCatalogo, basura.recibidos]);

  tit('10. EL CATÁLOGO SE ARMA DESDE STOCKER');
  /*
   * Lo que no puede pasar: que se pierdan las fotos (se cargan acá, una por
   * una), que vuelva lo que se quitó a mano, que se pise un color corregido, o
   * que un producto nuevo salga publicado sin fotos.
   */
  const prueba = db.prepare("SELECT * FROM productos WHERE sku_agrupador = 'ISUPRU'").get();
  db.prepare("INSERT INTO fotos (producto_id, ruta) VALUES (?, 'fotos/remera.webp')").run(prueba.id);
  db.prepare("UPDATE variantes SET color = 'Negro Azabache', color_manual = 1 WHERE sku = 'ISUPRU-NEG-M'").run();
  db.prepare("INSERT INTO variantes_quitadas (sku, producto_id, color, quitada_en) VALUES ('ISUPRU-ROJ-M', ?, 'Rojo', ?)")
    .run(prueba.id, new Date().toISOString());
  db.prepare("INSERT INTO productos (sku_agrupador, titulo, precio) VALUES ('ISUVIEJO', 'Producto que STOCKER ya no manda', 5000)").run();
  db.prepare("INSERT INTO variantes (producto_id, sku, color, talle, orden_talle) SELECT id, 'ISUVIEJO-NEG-M', 'Negro', 'M', 2 FROM productos WHERE sku_agrupador = 'ISUVIEJO'").run();
  const stockAntes = db.prepare("SELECT stock FROM variantes WHERE sku = 'ISUPRU-NEG-M'").get().stock;
  const v = (sku, color, talle, precioMayorista) => ({ sku, color, talle, precioMayorista });
  const DESCRIPCION_STOCKER = 'Remera de algodón peinado 24/1. Calce recto, cuello redondo con ribete. Se lava a mano o en lavarropas con agua fría.';
  fs.writeFileSync(path.join(CARPETA, '_catalogo.json'), JSON.stringify({ productos: [
    { skuAgrupador: 'ISUPRU', titulo: 'Remera de prueba v2', categoria: 'Remeras', modelo: 'Clásica', genero: 'Mujer',
      precioMayorista: 11000, descripcion: DESCRIPCION_STOCKER,
      variantes: [v('ISUPRU-NEG-M', 'Negro', 'M', 11000), v('ISUPRU-NEG-L', 'Negro', 'L', 11500), v('ISUPRU-ROJ-M', 'Rojo', 'M', 11000)] },
    { skuAgrupador: 'ISUNUE', titulo: 'Buzo nuevo', categoria: 'Buzos', modelo: null, genero: null, precioMayorista: 20000,
      variantes: [v('ISUNUE-NEG-S', 'Negro', 'S', 20000)] },
  ] }));

  const cat = await stocker.sincronizarCatalogo();
  chk('trae los dos productos, uno nuevo', [2, 1], [cat.productos, cat.nuevos]);
  const despues = db.prepare("SELECT * FROM productos WHERE sku_agrupador = 'ISUPRU'").get();
  chk('el que ya estaba es el mismo (mismo id), actualizado', [prueba.id, 'Remera de prueba v2', 11000, 'Clásica'],
    [despues.id, despues.titulo, despues.precio, despues.modelo]);
  chk('conserva sus fotos y sigue publicado', [1, 1],
    [db.prepare('SELECT COUNT(*) AS n FROM fotos WHERE producto_id = ?').get(prueba.id).n, despues.visible]);
  chk('suma el talle nuevo con su precio', 11500, db.prepare("SELECT precio FROM variantes WHERE sku = 'ISUPRU-NEG-L'").get()?.precio);
  chk('no vuelve lo que se quitó a mano', undefined, db.prepare("SELECT 1 FROM variantes WHERE sku = 'ISUPRU-ROJ-M'").get());
  chk('ni pisa un color corregido en el panel', 'Negro Azabache', db.prepare("SELECT color FROM variantes WHERE sku = 'ISUPRU-NEG-M'").get().color);
  chk('el producto nuevo entra oculto, hasta que tenga fotos', 0,
    db.prepare("SELECT visible FROM productos WHERE sku_agrupador = 'ISUNUE'").get()?.visible);
  chk('lo que STOCKER no manda no se borra, queda dado de baja', true,
    Boolean(db.prepare("SELECT 1 FROM variantes WHERE sku = 'ISUVIEJO-NEG-M' AND baja_stocker IS NOT NULL").get()));
  chk('y el stock no se toca', stockAntes, db.prepare("SELECT stock FROM variantes WHERE sku = 'ISUPRU-NEG-M'").get().stock);
  const otra = await stocker.sincronizarCatalogo();
  chk('traerlo otra vez no duplica nada', [0, 2], [otra.nuevos, db.prepare("SELECT COUNT(*) AS n FROM variantes WHERE producto_id = ?").get(prueba.id).n]);
  chk('y el panel sabe cuándo fue la última vez', 2, stocker.ultimoCatalogo()?.resumen?.productos);

  /*
   * La descripción: la de STOCKER va aparte de la cargada en el panel. La del
   * panel gana; vacía, vuelve la de STOCKER. Se mira en el catálogo público,
   * que es lo que lee el cliente.
   */
  const publicas = require('../src/rutas/publicas');
  const app = require('express')().use('/api', publicas);
  const servidor = await new Promise((ok) => { const s = app.listen(0, '127.0.0.1', () => ok(s)); });
  const descripcionPublica = async () => {
    const r = await fetch(`http://127.0.0.1:${servidor.address().port}/api/catalogo`);
    return (await r.json()).productos.find((x) => x.sku === 'ISUPRU')?.descripcion;
  };
  const ponerPropia = (texto) => db.prepare("UPDATE productos SET descripcion = ? WHERE sku_agrupador = 'ISUPRU'").run(texto);
  chk('guarda la descripción de STOCKER aparte', [DESCRIPCION_STOCKER, null],
    Object.values(db.prepare("SELECT stocker_descripcion, descripcion FROM productos WHERE sku_agrupador = 'ISUPRU'").get()));
  chk('sin descripción propia, el cliente ve la de STOCKER', DESCRIPCION_STOCKER, await descripcionPublica());
  ponerPropia('La cargada en el panel.');
  await stocker.sincronizarCatalogo();
  chk('la del panel gana, y otra sincronización no la pisa', 'La cargada en el panel.', await descripcionPublica());
  ponerPropia(null);
  chk('borrada en el panel, vuelve la de STOCKER', DESCRIPCION_STOCKER, await descripcionPublica());
  ponerPropia('   ');
  chk('y solo espacios cuenta como vacía', DESCRIPCION_STOCKER, await descripcionPublica());
  ponerPropia(null);
  fs.writeFileSync(path.join(CARPETA, '_catalogo.json'), JSON.stringify({ productos: [
    { skuAgrupador: 'ISUPRU', titulo: 'Remera de prueba v2', categoria: 'Remeras', precioMayorista: 11000,
      variantes: [v('ISUPRU-NEG-M', 'Negro', 'M', 11000)] },
  ] }));
  await stocker.sincronizarCatalogo();
  chk('si STOCKER la saca, se saca acá también', null, await descripcionPublica());
  servidor.close();

  /*
   * Las bajas: lo que STOCKER deja de mandar se esconde, nunca se borra, y las
   * guardas impiden que una respuesta mala esconda el catálogo.
   */
  tit('LAS BAJAS DEL CATÁLOGO');
  const app2 = require('express')().use('/api', publicas);
  const srv2 = await new Promise((ok) => { const s = app2.listen(0, '127.0.0.1', () => ok(s)); });
  const skusPublicos = async () => {
    const r = await fetch(`http://127.0.0.1:${srv2.address().port}/api/catalogo`);
    return (await r.json()).productos.flatMap((x) => x.combinaciones.map((y) => y.sku)).sort();
  };
  const estado = (sku) => db.prepare('SELECT baja_stocker AS b FROM variantes WHERE sku = ?').get(sku)?.b;
  const catalogo = (productos, extra = {}) => fs.writeFileSync(path.join(CARPETA, '_catalogo.json'),
    JSON.stringify({ negocio: 7, productos, ...extra }));
  const prod = (variantes) => ({ skuAgrupador: 'ISUPRU', titulo: 'Remera de prueba v2', categoria: 'Remeras', precioMayorista: 11000,
    variantes: variantes.map((x) => v(x, 'Negro', x.endsWith('-L') ? 'L' : 'M', 11000)) });
  const { armarPedido } = require('../src/pedidos');

  chk('la variante que falta no sale en el catálogo público', ['ISUPRU-NEG-M'], await skusPublicos());
  chk('ni el producto sin variantes vivas', false, (await (await fetch(`http://127.0.0.1:${srv2.address().port}/api/catalogo`)).json())
    .productos.some((x) => x.sku === 'ISUVIEJO'));
  chk('y sigue en la base (no se pierde historia)', true, Boolean(db.prepare("SELECT 1 FROM variantes WHERE sku = 'ISUPRU-NEG-L'").get()));
  const pedidoBaja = armarPedido([{ skuAgrupador: 'ISUPRU', cantidades: { 'ISUPRU-NEG-L': 2 } }]);
  chk('un pedido con esa variante dice que ya no existe', [0, 1], [pedidoBaja.items.length, pedidoBaja.errores.length]);

  catalogo([prod(['ISUPRU-NEG-M', 'ISUPRU-NEG-L'])]);
  const reactiva = await stocker.sincronizarCatalogo();
  chk('si vuelve, se reactiva y se ofrece otra vez', [1, null, ['ISUPRU-NEG-L', 'ISUPRU-NEG-M']],
    [reactiva.reactivadas, estado('ISUPRU-NEG-L'), await skusPublicos()]);

  db.prepare("INSERT INTO variantes (producto_id, sku, color, talle, orden_talle, solo_portal) VALUES (?, 'ISUPRU-PANEL-M', 'Verde', 'M', 2, 1)").run(prueba.id);
  catalogo([prod(['ISUPRU-NEG-M'])]);
  await stocker.sincronizarCatalogo();
  chk('una variante creada en el panel nunca se da de baja', [null, 'string'], [estado('ISUPRU-PANEL-M'), typeof estado('ISUPRU-NEG-L')]);

  catalogo([prod(['ISUPRU-NEG-M', 'ISUPRU-NEG-L'])]);
  await stocker.sincronizarCatalogo();
  catalogo([]);
  const vacio = await stocker.sincronizarCatalogo();
  chk('un catálogo vacío no esconde nada', ['vacio', 0, null], [vacio.frenado, vacio.bajas, estado('ISUPRU-NEG-L')]);
  catalogo([prod(['ISUPRU-NEG-M'])], { truncado: true });
  const cortado = await stocker.sincronizarCatalogo();
  chk('un catálogo cortado tampoco', [0, null], [cortado.bajas, estado('ISUPRU-NEG-L')]);

  // Baja masiva: 30 variantes que dejan de venir de golpe esperan a repetirse.
  db.prepare("INSERT INTO productos (sku_agrupador, titulo, precio) VALUES ('ISUMAS', 'Liquidación', 1000)").run();
  const mas = db.prepare("SELECT id FROM productos WHERE sku_agrupador = 'ISUMAS'").get().id;
  const insMas = db.prepare("INSERT INTO variantes (producto_id, sku, color, talle, orden_talle) VALUES (?, ?, 'Negro', 'M', 2)");
  for (let i = 0; i < 30; i += 1) insMas.run(mas, `ISUMAS-${i}`);
  catalogo([prod(['ISUPRU-NEG-M', 'ISUPRU-NEG-L'])]);
  const primera = await stocker.sincronizarCatalogo();
  chk('una baja masiva frena en la primera pasada', ['masivo', 0, null], [primera.frenado, primera.bajas, estado('ISUMAS-0')]);
  const segunda = await stocker.sincronizarCatalogo();
  chk('y se aplica al repetirse', [null, 30, true], [segunda.frenado, segunda.bajas, Boolean(estado('ISUMAS-0'))]);

  const antes = db.prepare('SELECT COUNT(*) n FROM variantes WHERE baja_stocker IS NULL').get().n;
  catalogo([prod(['ISUPRU-NEG-M'])], { negocio: 99 });
  let errNegocio = null;
  await stocker.sincronizarCatalogo().catch((e) => { errNegocio = e.message; });
  chk('un catálogo de otro negocio da error y no cambia nada', [true, antes],
    [Boolean(errNegocio), db.prepare('SELECT COUNT(*) n FROM variantes WHERE baja_stocker IS NULL').get().n]);

  const { importarFilas } = require('../src/excel');
  importarFilas([{ skuAgrupador: 'ISUPRU', titulo: 'Remera de prueba v2', skuVariante: 'ISUPRU-NEG-M', color: 'Negro', talle: 'M' }], { visibleNuevos: false });
  chk('subir la planilla nunca esconde nada', antes, db.prepare('SELECT COUNT(*) n FROM variantes WHERE baja_stocker IS NULL').get().n);

  // Lo que entró por planilla y STOCKER nunca manda (packs, feria) queda protegido, aun en la primera pasada.
  importarFilas([{ skuAgrupador: 'ISUPLAN', titulo: 'Pack de planilla', skuVariante: 'ISUPLAN-1', color: 'Negro', talle: 'M' }], { visibleNuevos: false });
  chk('lo de la planilla nace protegido', 1, db.prepare("SELECT solo_portal s FROM variantes WHERE sku = 'ISUPLAN-1'").get().s);
  catalogo([prod(['ISUPRU-NEG-M', 'ISUPRU-NEG-L'])]);
  await stocker.sincronizarCatalogo();
  chk('y la sincronización no lo esconde', null, estado('ISUPLAN-1'));

  // Misma clave color/talle: la baja vieja (otro SKU) y la recreada viva. El reenvío usa la viva.
  const pm = db.prepare("SELECT id FROM productos WHERE sku_agrupador = 'ISUPRU'").get().id;
  db.prepare("INSERT INTO variantes (producto_id, sku, color, talle, orden_talle, baja_stocker) VALUES (?, 'ISUPRU-NEG-M-BAJA9', 'Negro', 'M', 2, '2026-01-01')").run(pm);
  const lin = stocker.lineasDelPedido({ items: JSON.stringify([{ skuAgrupador: 'ISUPRU', titulo: 'x',
    detalle: [{ color: 'Negro', talle: 'M', talles: [{ talle: 'M', cantidad: 1 }] }] }]) });
  chk('el reenvío resuelve con la variante viva, no con la dada de baja', 'ISUPRU-NEG-M', lin[0]?.sku);
  srv2.close();

  /*
   * Que la vuelta falle en silencio es peor que la ida fallando: los pedidos
   * salen igual y nadie se entera de que ya hay una respuesta esperando.
   */
  queContesta.kill();
  await esperar(200);
  await stocker.traerResoluciones().catch(() => {});
  const conVueltaCaida = stocker.estadoPublico();
  chk('si la vuelta falla, el panel lo dice', true, Boolean(conVueltaCaida.vuelta));
  chk('y tampoco ahí sale la dirección', false,
    JSON.stringify(conVueltaCaida).includes(String(PUERTO)));

  console.log(`\n\x1b[1m─────────────────────────────\x1b[0m\n  \x1b[32mPasaron: ${ok}\x1b[0m   \x1b[31mFallaron: ${ko}\x1b[0m`);
  fs.rmSync(CARPETA, { recursive: true, force: true });
  process.exit(ko ? 1 : 0);
})().catch((e) => { console.error('ERROR', e); process.exit(1); });
