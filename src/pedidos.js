const { db, ordenDeTalle, proximoNumeroDePedido, leerConfig, guardarConfig } = require('./db');

/*
 * Armado y valorización del pedido.
 *
 * ── Los precios los pone el servidor, siempre ──
 *
 * El navegador manda QUÉ y CUÁNTO; nunca a cuánto. Confiar en el precio que
 * llega del cliente es dejar que cualquiera edite el total desde la consola del
 * navegador, y el pedido llegaría al depósito valorizado en lo que el
 * comprador quiso.
 */

const CAMPOS_CLIENTE = {
  nombre: 'Nombre y apellido',
  cuit: 'CUIT',
  telefono: 'Teléfono',
  provincia: 'Provincia',
  ciudad: 'Ciudad',
  codigoPostal: 'Código postal',
  direccion: 'Dirección',
  formaEnvio: 'Forma de envío',
};
const OPCIONALES = ['email', 'entreCalles'];

const limpiar = (v) => String(v ?? '').trim();

const TOPE_POR_RENGLON = 10_000;
const LARGO_ENVIO = 60;

/*
 * El CUIT se valida de verdad, con su dígito verificador.
 *
 * Comprobar sólo que tenga once números deja pasar cualquier número inventado,
 * y el error aparece recién al facturar — cuando el pedido ya se armó, se
 * embaló y salió.
 */
function cuitValido(cuit) {
  const d = limpiar(cuit).replace(/\D/g, '');
  if (d.length !== 11) return false;
  const pesos = [5, 4, 3, 2, 7, 6, 5, 4, 3, 2];
  const suma = pesos.reduce((acc, p, i) => acc + p * Number(d[i]), 0);
  let verificador = 11 - (suma % 11);
  if (verificador === 11) verificador = 0;
  if (verificador === 10) verificador = 9;
  return verificador === Number(d[10]);
}

function validarCliente(datos = {}) {
  const errores = {};
  const cliente = {};

  for (const [campo, etiqueta] of Object.entries(CAMPOS_CLIENTE)) {
    const valor = limpiar(datos[campo]);
    if (!valor) errores[campo] = `${etiqueta} es obligatorio.`;
    cliente[campo] = valor;
  }
  for (const campo of OPCIONALES) cliente[campo] = limpiar(datos[campo]);

  if (cliente.cuit && !cuitValido(cliente.cuit)) {
    errores.cuit = 'Ese CUIT no es válido. Revisá los números.';
  }
  if (cliente.email && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(cliente.email)) {
    errores.email = 'Ese email no parece válido.';
  }
  if (cliente.codigoPostal && !/^[A-Za-z]?\d{4}[A-Za-z]{0,3}$/.test(cliente.codigoPostal.replace(/\s/g, ''))) {
    errores.codigoPostal = 'El código postal no parece válido (ej. 1425 o C1425DFG).';
  }

  /*
   * La forma de envío es texto libre, con un largo que entre en el rótulo.
   *
   * La escribe el cliente —cada uno trabaja con su transporte— y termina
   * impresa en un recuadro de cinco centímetros: un párrafo pegado ahí sale en
   * letra de hormiga o cortado, y el paquete viaja con el dato a medias.
   */
  if (cliente.formaEnvio.length > LARGO_ENVIO) {
    errores.formaEnvio = `Escribilo más corto: hasta ${LARGO_ENVIO} caracteres.`;
  }

  /*
   * Un dato tapado que llegó hasta acá no se pudo cambiar por el guardado: el
   * CUIT no es el de ese cliente, o se tocó a medias. Guardarlo así dejaría un
   * pedido con un teléfono de puntitos.
   */
  if (cliente.telefono.includes('•')) errores.telefono = 'Volvé a escribir el teléfono completo.';
  if (cliente.email.includes('•')) errores.email = 'Volvé a escribir el email completo.';

  return { cliente, errores };
}

/**
 * Convierte el carrito del navegador en el pedido valorizado.
 *
 * Devuelve `{ items, total, unidades, errores }`. Cada ítem trae el desglose
 * por color con sus talles, que es la forma en que se arma el pedido en el
 * depósito y la que va al PDF.
 *
 * `sinPausadas`: lo pausado a mano en Stocker no se puede pedir (ni suelto ni
 * dentro de una curva, igual que en el catálogo). Lo piden los pedidos nuevos
 * del cliente; el panel del dueño NO lo usa, porque al rearmar un pedido ya
 * hecho no puede perder en silencio un renglón que se pausó después.
 */
function armarPedido(carrito = [], { sinPausadas = false } = {}) {
  const errores = [];
  const items = [];
  let total = 0;
  let unidades = 0;

  const buscarProducto = db.prepare(`
    SELECT p.*, c.nombre AS categoria
    FROM productos p LEFT JOIN categorias c ON c.id = p.categoria_id
    WHERE p.sku_agrupador = ?`);
  /*
   * El color y el talle salen con el nombre que ve el cliente, no con el que
   * trajo la planilla.
   *
   * En la base conviven veintinueve escrituras del mismo color —"Moline",
   * "Gris", "Beis", "Crema"— que la pantalla muestra unificadas. Armando el
   * pedido con el texto crudo, el cliente pedía "Melang" y al depósito le
   * llegaba "Moline": el mismo pedido escrito de dos formas, y quien prepara
   * el bulto tiene que adivinar si es el mismo color.
   */
  const buscarVariantes = db.prepare(`
    SELECT v.*,
           COALESCE(c.nombre, v.color) AS color,
           COALESCE(t.nombre, v.talle) AS talle,
           COALESCE(t.orden, v.orden_talle) AS orden_talle
    FROM variantes v
    LEFT JOIN colores c ON c.id = v.color_id
    LEFT JOIN talles  t ON t.id = v.talle_id
    WHERE v.producto_id = ? AND v.baja_stocker IS NULL`);

  for (const entrada of Array.isArray(carrito) ? carrito : []) {
    const producto = buscarProducto.get(limpiar(entrada?.skuAgrupador));
    if (!producto) { errores.push(`El producto ${entrada?.skuAgrupador} ya no está en el catálogo.`); continue; }
    if (!producto.visible) { errores.push(`"${producto.titulo}" ya no está disponible.`); continue; }

    const todas = buscarVariantes.all(producto.id);
    const pausadas = sinPausadas ? todas.filter((v) => v.pausado) : [];
    const variantes = sinPausadas ? todas.filter((v) => !v.pausado) : todas;
    // STOCKER dio de baja todas sus variantes (o las pausó): no se descarta callado.
    if (!variantes.length) { errores.push(`"${producto.titulo}" ya no está disponible.`); continue; }
    const porSku = new Map(variantes.map((v) => [v.sku, v]));

    // Cantidades por SKU de variante. Las curvas ya vienen resueltas a
    // cantidades desde el navegador, pero se recalculan acá igual: el número de
    // curvas es el dato, y las cantidades son su consecuencia.
    const cantidades = new Map();
    const sumar = (sku, n) => cantidades.set(sku, (cantidades.get(sku) || 0) + n);

    const curvas = Math.max(0, Math.trunc(Number(entrada?.curvas) || 0));
    if (curvas > 0) for (const v of variantes) sumar(v.sku, curvas);

    /*
     * Curvas de un color solo.
     *
     * La curva entera trae una unidad de cada color, y para el que quiere
     * reponer nada más que el negro eso lo obliga a llevarse los otros once.
     * Acá se pide una unidad de cada talle, pero de un color elegido.
     *
     * Igual que la curva general: el navegador manda cuántas curvas y de qué
     * color, y las cantidades las deduce el servidor mirando qué talles tiene
     * ese color de verdad.
     */
    const curvasDeColorAplicadas = {};
    const porColorPedido = entrada?.curvasPorColor;
    if (porColorPedido && typeof porColorPedido === 'object') {
      for (const [color, valor] of Object.entries(porColorPedido)) {
        const n = Math.max(0, Math.trunc(Number(valor) || 0));
        if (!n) continue;
        const delColor = variantes.filter((v) => (v.color || '') === color);
        if (!delColor.length) {
          const pausado = pausadas.some((v) => (v.color || '') === color);
          errores.push(`El color ${color} de "${producto.titulo}" ya no está${pausado ? ' disponible' : ''}.`);
          continue;
        }
        for (const v of delColor) sumar(v.sku, n);
        curvasDeColorAplicadas[color] = n;
      }
    }

    for (const [sku, valor] of Object.entries(entrada?.cantidades || {})) {
      const n = Math.max(0, Math.trunc(Number(valor) || 0));
      if (!n) continue;
      /*
       * Un techo por renglón.
       *
       * Diez mil unidades de un mismo talle y color no es un pedido mayorista,
       * es un cero de más al tipear. Sin tope, el pedido se guarda valorizado
       * en una cifra absurda y alguien tiene que darse cuenta a mano.
       */
      if (n > TOPE_POR_RENGLON) {
        errores.push(`${n} unidades de un solo talle es demasiado. Revisá el número.`);
        continue;
      }
      const pausada = pausadas.find((v) => v.sku === sku);
      if (pausada) { errores.push(`${pausada.color} talle ${pausada.talle} de "${producto.titulo}" ya no está disponible.`); continue; }
      if (!porSku.has(sku)) { errores.push(`Una talle/color de "${producto.titulo}" ya no existe.`); continue; }
      sumar(sku, n);
    }

    if (!cantidades.size) continue;

    // Desglose por color, con los talles ordenados como en la matriz.
    const porColor = new Map();
    let unidadesItem = 0;
    let subtotal = 0;

    for (const [sku, n] of cantidades) {
      const v = porSku.get(sku);
      const precio = v.precio ?? producto.precio;
      unidadesItem += n;
      subtotal += precio * n;

      const color = v.color || '';
      if (!porColor.has(color)) porColor.set(color, []);
      porColor.get(color).push({ talle: v.talle || 'Único', cantidad: n, orden: v.orden_talle });
    }

    const detalle = [...porColor.entries()]
      .sort((a, b) => a[0].localeCompare(b[0], 'es'))
      .map(([color, talles]) => ({
        color,
        talles: talles.sort((a, b) => a.orden - b.orden).map(({ talle, cantidad }) => ({ talle, cantidad })),
      }));

    items.push({
      skuAgrupador: producto.sku_agrupador,
      titulo: producto.titulo,
      categoria: producto.categoria || 'Sin categoría',
      precio: producto.precio,
      curvas,
      curvasPorColor: curvasDeColorAplicadas,
      unidades: unidadesItem,
      subtotal,
      detalle,
    });
    unidades += unidadesItem;
    total += subtotal;
  }

  return { items, total, unidades, errores };
}

/*
 * El pedido entra esperando stock ('pendiente'): antes de prepararlo ISUWAYA
 * revisa que tenga todo, y desde el panel lo confirma, lo rearma o lo cancela.
 */
function guardarPedido({
  cliente, items, total, unidades, clienteId = null, conSesion = false, datosGuardados = [], origen = null,
}) {
  const numero = proximoNumeroDePedido();
  const creadoEn = new Date().toISOString();
  const info = db.prepare(`
    INSERT INTO pedidos (numero, cliente, items, total, unidades, estado, creado_en,
                         cliente_id, con_sesion, datos_guardados, origen)
    VALUES (?, ?, ?, ?, ?, 'pendiente', ?, ?, ?, ?, ?)`)
    .run(numero, JSON.stringify(cliente), JSON.stringify(items), total, unidades, creadoEn,
      clienteId, conSesion ? 1 : 0, datosGuardados.length ? JSON.stringify(datosGuardados) : null, origen);
  return {
    id: info.lastInsertRowid, numero, cliente, items, total, unidades, creado_en: creadoEn,
    cliente_id: clienteId, con_sesion: conSesion ? 1 : 0, origen,
  };
}

// ── El mínimo de compra ───────────────────────────────────────────
/*
 * Cuánto tiene que sumar un pedido para que el portal lo acepte.
 *
 * Es mayorista: por debajo de cierto monto el envío y el papeleo se comen la
 * venta. El número lo pone ISUWAYA desde el panel y puede cambiar cuando
 * quiera, así que no vive en el código ni en una variable del servidor: vive
 * en la configuración, como el grupo de WhatsApp.
 *
 * Cero significa sin mínimo, que es como arranca: un portal recién instalado
 * no puede estar rechazando pedidos por una regla que nadie configuró.
 */
const TOPE_MINIMO = 1_000_000_000;   // mil millones: un dedazo, no un mínimo

function minimoDeCompra() {
  const n = Number(leerConfig('minimo_compra') || 0);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

/*
 * El monto, escrito como lo escribe una persona acá.
 *
 * "150.000" son ciento cincuenta mil, no ciento cincuenta: el punto es el
 * separador de miles y la coma el decimal. Leerlo con Number() a secas
 * convertía un mínimo de $ 150.000 en uno de $ 150 sin que nadie lo notara
 * hasta que entrara el primer pedido de doscientos pesos.
 */
function aNumero(valor) {
  const texto = String(valor ?? '').trim().replace(/[^\d.,-]/g, '');
  if (!texto) return NaN;
  if (texto.includes(',')) return Number(texto.replace(/\./g, '').replace(',', '.'));
  // Sólo son miles si van de a tres: "150.000" sí, "150.5" no.
  if (/^-?\d{1,3}(\.\d{3})+$/.test(texto)) return Number(texto.replace(/\./g, ''));
  return Number(texto);
}

function guardarMinimoDeCompra(valor) {
  const n = aNumero(valor);
  if (!Number.isFinite(n) || n < 0) {
    throw Object.assign(new Error('El mínimo tiene que ser un número de cero para arriba.'), { status: 400 });
  }
  if (n > TOPE_MINIMO) {
    throw Object.assign(new Error('Ese mínimo es imposible. Revisá el número.'), { status: 400 });
  }
  const redondeado = Math.round(n);
  guardarConfig('minimo_compra', String(redondeado));
  return redondeado;
}

/*
 * Qué le falta a un pedido para llegar al mínimo.
 *
 * Devuelve null cuando ya llega —o cuando no hay mínimo—, así quien llama
 * pregunta una sola cosa. El faltante se calcula acá y no en el navegador
 * porque es el mismo número que se muestra y el que se exige.
 */
function faltaParaElMinimo(total) {
  const minimo = minimoDeCompra();
  const suma = Number(total) || 0;
  if (!minimo || suma >= minimo) return null;
  return { minimo, falta: minimo - suma };
}

function leerPedido(numero) {
  const fila = db.prepare('SELECT * FROM pedidos WHERE numero = ?').get(numero);
  if (!fila) return null;
  return { ...fila, cliente: JSON.parse(fila.cliente), items: JSON.parse(fila.items) };
}

module.exports = {
  validarCliente, cuitValido, armarPedido, guardarPedido, leerPedido, CAMPOS_CLIENTE,
  minimoDeCompra, guardarMinimoDeCompra, faltaParaElMinimo,
};
