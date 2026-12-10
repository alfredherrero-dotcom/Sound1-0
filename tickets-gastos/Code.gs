/**
 * Tickets de gastos — Google Apps Script
 *
 * - Haces una foto del ticket desde el móvil.
 * - Se lee automáticamente (OCR de Google Drive) para sugerir fecha, hora,
 *   comercio e importe; tú los revisas, eliges categoría y proyecto.
 * - Se guarda en Drive como PDF (más la foto original) en
 *   "<carpeta elegida>/AAAA/MM - Mes".
 * - Se añade una fila a la hoja de cálculo:
 *   Fecha | Hora | Comercio | Categoría | Proyecto | Importe
 *   (el comercio enlaza al PDF).
 * - Totales por periodo y proyecto en la app y en la pestaña "Resumen".
 * - Carpeta, nombre de la hoja y categorías se cambian desde ⚙️ Ajustes.
 */

/** Valores por defecto (se pueden cambiar desde la pantalla de Ajustes). */
const CONFIG = {
  NOMBRE_CARPETA: 'Tickets de gastos',
  NOMBRE_HOJA: 'Registro general (no tocar)',   // registro automático con todos los tickets
  NOMBRE_HOJA_ANTIGUO: 'Gastos - Tickets',
  NOMBRE_PESTANA: 'Gastos',
  NOMBRE_RESUMEN: 'Resumen',
  SUBCARPETA_FOTOS: 'Fotos originales',
  CATEGORIAS: ['Comida', 'Transporte', 'Combustible', 'Alojamiento', 'Parking y peajes',
    'Material', 'Teléfono e internet', 'Otros'],
};

const COL = { FECHA: 1, HORA: 2, COMERCIO: 3, CATEGORIA: 4, PROYECTO: 5, IMPORTE: 6, ESTADO: 7 };
const NCOLS = 6;
const CABECERAS = ['Fecha', 'Hora', 'Comercio', 'Categoría', 'Proyecto', 'Importe'];
const MAX_RECORDADOS = 100; // comercios cuya categoría se recuerda

const MESES = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio',
  'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];

/* ------------------------------------------------------------------ */
/* Web app                                                             */
/* ------------------------------------------------------------------ */

function doGet() {
  return HtmlService.createHtmlOutputFromFile('Index')
    .setTitle('Tickets de gastos')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1')
    .addMetaTag('mobile-web-app-capable', 'yes')
    .addMetaTag('apple-mobile-web-app-capable', 'yes');
}

/**
 * Ejecuta esta función una vez desde el editor para autorizar permisos
 * y crear la carpeta y la hoja de cálculo.
 */
function configurar() {
  const carpeta = obtenerCarpetaRaiz_();
  const hoja = obtenerHoja_();
  revisarResumen_(hoja.getParent());
  console.log('Carpeta: ' + carpeta.getUrl());
  console.log('Hoja de cálculo: ' + hoja.getParent().getUrl());
}

/** Datos para la pantalla principal: listas, enlaces y últimos tickets. */
function obtenerResumen() {
  const carpeta = obtenerCarpetaRaiz_();
  const hoja = obtenerHoja_();
  try { revisarResumen_(hoja.getParent()); } catch (e) { console.warn('Resumen: ' + e); }
  const tz = Session.getScriptTimeZone();
  const ultimaFila = hoja.getLastRow();
  const ultimos = [];
  const proyectos = {};
  const mes = { total: 0, tickets: 0 };

  if (ultimaFila > 1) {
    const n = ultimaFila - 1;
    const hoy = new Date();
    const todas = hoja.getRange(2, 1, n, COL.ESTADO).getValues();
    todas.forEach(function (v) {
      if (String(v[COL.ESTADO - 1]).trim()) return; // borrado
      const p = String(v[COL.PROYECTO - 1]).trim();
      if (p) proyectos[p] = true;
      const f = v[COL.FECHA - 1];
      const imp = Number(v[COL.IMPORTE - 1]);
      if (f instanceof Date && !isNaN(imp) &&
          f.getFullYear() === hoy.getFullYear() && f.getMonth() === hoy.getMonth()) {
        mes.total += imp;
        mes.tickets++;
      }
    });
    mes.total = redondear_(mes.total);

    for (let i = todas.length - 1; i >= 0 && ultimos.length < 5; i--) {
      const v = todas[i];
      if (String(v[COL.ESTADO - 1]).trim() || !v[COL.COMERCIO - 1]) continue;
      const enlace = hoja.getRange(i + 2, COL.COMERCIO).getRichTextValue();
      ultimos.push({
        fecha: v[0] instanceof Date ? Utilities.formatDate(v[0], tz, 'dd/MM/yyyy') : String(v[0]),
        hora: v[1] instanceof Date ? Utilities.formatDate(v[1], tz, 'HH:mm') : String(v[1]),
        comercio: String(v[2]),
        categoria: String(v[3]),
        proyecto: String(v[4]),
        importe: Number(v[5]) || 0,
        url: enlace ? enlace.getLinkUrl() : null,
      });
    }
  }

  return {
    carpetaUrl: carpeta.getUrl(),
    hojaUrl: hoja.getParent().getUrl(),
    nombreHoja: hoja.getParent().getName(),
    ultimos: ultimos,
    mes: mes,
    listaProyectos: listarProyectos(),
    categorias: obtenerCategorias_(),
    proyectos: Object.keys(proyectos).sort(function (a, b) { return a.localeCompare(b, 'es'); }),
    ultimoProyecto: props_().getProperty('ULTIMO_PROYECTO') || '',
    categoriaPorComercio: leerRecordados_(),
    firmante: firmanteParaPantalla_(false),
    precioKm: precioKm_(),
    destinatario: props_().getProperty('ULTIMO_DESTINATARIO') || '',
  };
}

/**
 * Lee el ticket con el OCR de Google Drive y sugiere los datos.
 * No guarda nada todavía.
 */
function analizarTicket(imagenBase64, mimeType) {
  const blob = Utilities.newBlob(
    Utilities.base64Decode(imagenBase64), mimeType || 'image/jpeg', 'ticket.jpg');

  // La foto se guarda ya en Drive: al guardar el ticket no hace falta volver a subirla.
  let tempId = null;
  try {
    limpiarTemporales_();
    tempId = carpetaTemporal_().createFile(blob.copyBlob().setName('ticket-' + Date.now() + '.jpg')).getId();
  } catch (e) {
    console.warn('No se pudo guardar la foto temporal: ' + e);
  }

  let texto = '';
  let docId = null;
  try {
    const doc = Drive.Files.create(
      { name: 'tmp-ocr-ticket', mimeType: MimeType.GOOGLE_DOCS },
      blob,
      { ocrLanguage: 'es', fields: 'id' });
    docId = doc.id;
    texto = DocumentApp.openById(docId).getBody().getText();
  } catch (e) {
    console.warn('OCR no disponible: ' + e);
  } finally {
    if (docId) {
      borrarTemporal_(docId);
    }
  }

  const tz = Session.getScriptTimeZone();
  const ahora = new Date();
  const encontrado = parsearTextoTicket_(texto);
  const comercio = encontrado.comercio || '';
  return {
    fecha: encontrado.fecha || Utilities.formatDate(ahora, tz, 'yyyy-MM-dd'),
    hora: encontrado.hora || Utilities.formatDate(ahora, tz, 'HH:mm'),
    comercio: comercio,
    importe: encontrado.importe != null ? encontrado.importe : '',
    categoria: comercio ? (leerRecordados_()[normalizar_(comercio)] || '') : '',
    tempId: tempId,
    detectado: {
      fecha: !!encontrado.fecha,
      hora: !!encontrado.hora,
      comercio: !!encontrado.comercio,
      importe: encontrado.importe != null,
    },
  };
}

/**
 * Guarda el ticket: PDF + foto original en Drive y fila en la hoja.
 * Es seguro repetir la llamada con el mismo idCliente (por ejemplo, si se
 * cortó la conexión): no se duplica, se devuelve el resultado anterior.
 * @param {{idCliente:string, tempId:string, imagenBase64:string, mimeType:string,
 *          fecha:string, hora:string, comercio:string, categoria:string,
 *          proyectoId:string, importe:(number|string)}} datos
 */
function guardarTicket(datos) {
  const idCliente = String(datos.idCliente || '').replace(/[^\w-]/g, '').slice(0, 64);
  const cache = CacheService.getScriptCache();
  const lock = LockService.getScriptLock();
  lock.waitLock(60000);
  try {
    if (idCliente) {
      const previo = cache.get('ticket_' + idCliente);
      if (previo) return JSON.parse(previo);
    }
    const r = guardarTicketSinBloqueo_(datos);
    if (idCliente) cache.put('ticket_' + idCliente, JSON.stringify(r), 21600);
    if (datos.tempId) borrarTemporal_(datos.tempId);
    return r;
  } finally {
    lock.releaseLock();
  }
}

function guardarTicketSinBloqueo_(datos) {
  const fecha = String(datos.fecha || '');
  const hora = String(datos.hora || '');
  const comercio = String(datos.comercio || '').trim();
  const categoria = String(datos.categoria || '').trim();
  const importe = aNumero_(String(datos.importe));
  const proyectoId = String(datos.proyectoId || '').trim();
  const p = proyectoId ? obtenerProyecto_(proyectoId) : null;
  if (p && p.estado === 'cerrado') throw new Error('El proyecto «' + p.nombre + '» está cerrado. Reábrelo desde Histórico.');
  if (p && p.estado === 'borrado') throw new Error('El proyecto «' + p.nombre + '» está borrado.');
  const proyecto = p ? p.nombre : '';

  const mFecha = fecha.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!mFecha) throw new Error('La fecha no es válida.');
  if (!/^\d{2}:\d{2}$/.test(hora)) throw new Error('La hora no es válida.');
  if (!comercio) throw new Error('Falta el nombre del comercio.');
  if (!categoria) throw new Error('Elige una categoría.');
  if (importe == null || isNaN(importe)) throw new Error('El importe no es válido.');
  if (!datos.imagenBase64 && !datos.tempId) throw new Error('Falta la foto del ticket.');

  const anio = mFecha[1];
  const mes = Number(mFecha[2]);
  const dia = Number(mFecha[3]);

  // Carpetas:
  //   con proyecto: carpeta del proyecto (con su hoja) / Fotos originales
  //   sin proyecto: <carpeta elegida> / Sin proyecto / 2026 / 11 - Noviembre / Fotos originales
  let destino;
  if (p) {
    destino = carpetaProyecto_(p);
  } else {
    const raiz = obtenerCarpetaRaiz_();
    const sinProyecto = obtenerSubcarpeta_(raiz, 'Sin proyecto');
    const carpetaAnio = obtenerSubcarpeta_(sinProyecto, anio);
    destino = obtenerSubcarpeta_(carpetaAnio, pad2_(mes) + ' - ' + MESES[mes - 1]);
  }

  const importeTexto = importe.toFixed(2).replace('.', ',') + ' €';
  const nombreBase = fecha + ' ' + hora.replace(':', 'h') + ' - ' +
    limpiarNombre_(comercio) + ' - ' + importeTexto;

  let imagen;
  if (datos.tempId) {
    try {
      imagen = DriveApp.getFileById(datos.tempId).getBlob();
    } catch (e) {
      if (!datos.imagenBase64) throw new Error('No encuentro la foto del ticket. Vuelve a hacerla, por favor.');
    }
  }
  if (!imagen) {
    imagen = Utilities.newBlob(Utilities.base64Decode(datos.imagenBase64), datos.mimeType || 'image/jpeg');
  }
  imagen.setName(nombreBase + (imagen.getContentType() === 'image/png' ? '.png' : '.jpg'));

  const info = [
    'Fecha: ' + pad2_(dia) + '/' + pad2_(mes) + '/' + anio + '   Hora: ' + hora,
    'Comercio: ' + comercio,
    'Categoría: ' + categoria + (proyecto ? '   Proyecto: ' + proyecto : ''),
    'Importe: ' + importeTexto,
  ];

  // Primero se prepara el PDF; si algo falla después, se borra lo creado
  // para no dejar archivos sueltos.
  const blobPdf = crearPdf_(imagen, nombreBase, info);
  const creados = [];
  const filasEscritas = [];
  try {
    // Se abren las hojas antes de crear nada, por si alguna no existe.
    const hoja = obtenerHoja_();
    const hp = p ? hojaProyecto_(p) : null;

    const pdf = destino.createFile(blobPdf);
    creados.push(pdf);
    const foto = obtenerSubcarpeta_(destino, CONFIG.SUBCARPETA_FOTOS).createFile(imagen);
    creados.push(foto);
    pdf.setDescription('Ticket de gasto. Foto original: ' + foto.getUrl());
    const enlace = SpreadsheetApp.newRichTextValue().setText(comercio).setLinkUrl(pdf.getUrl()).build();
    const fechaValor = new Date(Number(anio), mes - 1, dia);

    // Fila en la hoja del proyecto
    if (hp) {
      const filaP = hp.getLastRow() + 1;
      hp.getRange(filaP, 1, 1, P_NCOLS).setValues([[fechaValor, hora, comercio, categoria, importe]]);
      filasEscritas.push({ hoja: hp, fila: filaP, col: PCOL.COMERCIO });
      hp.getRange(filaP, PCOL.COMERCIO).setRichTextValue(enlace);
    }

    // Fila en el registro general
    const fila = hoja.getLastRow() + 1;
    hoja.getRange(fila, 1, 1, NCOLS).setValues([[fechaValor, hora, comercio, categoria, proyecto, importe]]);
    filasEscritas.push({ hoja: hoja, fila: fila, col: COL.COMERCIO });
    hoja.getRange(fila, COL.COMERCIO).setRichTextValue(enlace);
    SpreadsheetApp.flush();

    // Lo que viene después no es imprescindible: si falla, el ticket ya está guardado.
    try {
      if (p) {
        p.tickets = (p.tickets || 0) + 1;
        p.total = redondear_((p.total || 0) + importe);
        guardarProyecto_(p);
      }
      recordarCategoria_(comercio, categoria);
      props_().setProperty('ULTIMO_PROYECTO', proyectoId);
    } catch (e) {
      console.warn('Ticket guardado, pero no se actualizaron los datos auxiliares: ' + e);
    }
    return { pdfUrl: pdf.getUrl(), nombre: pdf.getName() };
  } catch (e) {
    // Se deshace todo: filas escritas (si siguen siendo las nuestras) y archivos.
    console.error('Error al guardar el ticket, se deshace: ' + (e && e.stack || e));
    filasEscritas.reverse().forEach(function (f) {
      try {
        if (String(f.hoja.getRange(f.fila, f.col).getValue()) === comercio) f.hoja.deleteRow(f.fila);
      } catch (x) { /* ignorar */ }
    });
    creados.forEach(function (f) { try { f.setTrashed(true); } catch (x) { /* ignorar */ } });
    throw e;
  }
}

function carpetaTemporal_() {
  return obtenerSubcarpeta_(obtenerCarpetaRaiz_(), 'Temporal (se vacía sola)');
}

/** Borra las fotos temporales de más de un día (tickets que no se llegaron a guardar). */
function limpiarTemporales_() {
  const limite = Date.now() - 24 * 3600 * 1000;
  const it = carpetaTemporal_().getFiles();
  while (it.hasNext()) {
    const f = it.next();
    if (f.getDateCreated().getTime() < limite) borrarTemporal_(f.getId());
  }
}

/**
 * Totales entre dos fechas (incluidas), opcionalmente de un proyecto.
 * @param {string} desde AAAA-MM-DD
 * @param {string} hasta AAAA-MM-DD
 * @param {string} proyecto '' = todos, '__sin__' = sin proyecto
 */
function obtenerTotales(desde, hasta, proyecto) {
  const d = fechaDesdeIso_(desde);
  const h = fechaDesdeIso_(hasta);
  if (!d || !h) throw new Error('Elige las fechas del periodo.');
  if (d > h) throw new Error('La fecha "Desde" es posterior a "Hasta".');
  const hFin = new Date(h.getFullYear(), h.getMonth(), h.getDate() + 1); // exclusivo

  const hoja = obtenerHoja_();
  const n = hoja.getLastRow() - 1;
  const res = { total: 0, tickets: 0, porCategoria: [], porProyecto: [] };
  if (n < 1) return res;

  const porCat = {};
  const porPro = {};
  hoja.getRange(2, 1, n, COL.ESTADO).getValues().forEach(function (v) {
    if (String(v[COL.ESTADO - 1]).trim()) return; // ticket o proyecto borrado
    const fecha = v[COL.FECHA - 1];
    const importe = Number(v[COL.IMPORTE - 1]);
    if (!(fecha instanceof Date) || isNaN(importe)) return;
    if (fecha < d || fecha >= hFin) return;
    const pro = String(v[COL.PROYECTO - 1]).trim();
    if (proyecto === '__sin__' ? pro !== '' : (proyecto && pro !== proyecto)) return;
    const cat = String(v[COL.CATEGORIA - 1]).trim() || 'Sin categoría';
    res.total += importe;
    res.tickets++;
    porCat[cat] = (porCat[cat] || 0) + importe;
    const clavePro = pro || 'Sin proyecto';
    porPro[clavePro] = (porPro[clavePro] || 0) + importe;
  });

  const aLista = function (obj) {
    return Object.keys(obj).map(function (k) { return { nombre: k, total: redondear_(obj[k]) }; })
      .sort(function (a, b) { return b.total - a.total; });
  };
  res.total = redondear_(res.total);
  res.porCategoria = aLista(porCat);
  res.porProyecto = aLista(porPro);
  return res;
}

/* ------------------------------------------------------------------ */
/* Proyectos: cada uno con su carpeta y su hoja de cálculo             */
/* ------------------------------------------------------------------ */

const PREFIJO_PROYECTO = 'PROY_';
const PCOL = { FECHA: 1, HORA: 2, COMERCIO: 3, CATEGORIA: 4, IMPORTE: 5 };
const P_NCOLS = 5;
const P_CABECERAS = ['Fecha', 'Hora', 'Comercio', 'Categoría', 'Importe'];
const NOMBRE_INFORME = 'Informe';
const FORMATO_EUROS = '#,##0.00 [$€-C0A]';

/** Proyectos activos (para el desplegable) y cerrados (histórico). */
function listarProyectos() {
  const todos = leerProyectos_().map(function (p) {
    return {
      id: p.id,
      nombre: p.nombre,
      estado: p.estado,
      tickets: p.tickets || 0,
      total: p.total || 0,
      creado: p.creado,
      cerrado: p.cerrado || null,
      hojaUrl: 'https://docs.google.com/spreadsheets/d/' + p.id + '/edit',
      carpetaUrl: 'https://drive.google.com/drive/folders/' + p.carpetaId,
      informeUrl: p.informeUrl || null,
      desde: p.desde || null,
      hasta: p.hasta || null,
      enviado: p.enviado || null,
      enviadoA: p.enviadoA || null,
      borrado: p.borrado || null,
      km: p.km || 0,
      importeKm: p.importeKm || 0,
      horas: p.horas || 0,
      jornadas: p.jornadas || 0,
      cobrar: redondear_((p.total || 0) + (p.importeKm || 0)),
    };
  });
  return {
    activos: todos.filter(function (p) { return p.estado === 'abierto'; })
      .sort(function (a, b) { return a.nombre.localeCompare(b.nombre, 'es'); }),
    cerrados: todos.filter(function (p) { return p.estado === 'cerrado'; })
      .sort(function (a, b) { return String(b.cerrado).localeCompare(String(a.cerrado)); }),
    borrados: todos.filter(function (p) { return p.estado === 'borrado'; })
      .sort(function (a, b) { return String(b.borrado).localeCompare(String(a.borrado)); })
      .map(function (p) {
        let recuperable = false;
        try { recuperable = DriveApp.getFolderById(leerCarpetaId_(p.id)).isTrashed(); } catch (e) { /* vaciado */ }
        p.recuperable = recuperable;
        return p;
      }),
  };
}

/** Crea un proyecto: carpeta + hoja "Gastos - <nombre>". */
function crearProyecto(nombre) {
  nombre = String(nombre || '').replace(/\s+/g, ' ').trim();
  if (!nombre) throw new Error('Escribe un nombre para el proyecto.');
  if (nombre.length > 80) throw new Error('El nombre es demasiado largo.');

  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const repetido = leerProyectos_().some(function (p) {
      return p.estado === 'abierto' && normalizar_(p.nombre) === normalizar_(nombre);
    });
    if (repetido) throw new Error('Ya hay un proyecto activo con ese nombre.');

    const carpeta = obtenerSubcarpeta_(obtenerCarpetaRaiz_(), limpiarNombre_(nombre));
    const ss = SpreadsheetApp.create('Gastos - ' + nombre);
    DriveApp.getFileById(ss.getId()).moveTo(carpeta);
    const hoja = ss.getSheets()[0].setName(CONFIG.NOMBRE_PESTANA);
    hoja.getRange(1, 1, 1, P_NCOLS).setValues([P_CABECERAS]).setFontWeight('bold').setBackground('#e8f0fe');
    hoja.setFrozenRows(1);
    hoja.getRange('A2:A').setNumberFormat('dd/mm/yyyy');
    hoja.getRange('B2:D').setNumberFormat('@');
    hoja.getRange('E2:E').setNumberFormat(FORMATO_EUROS);
    [100, 70, 240, 160, 100].forEach(function (ancho, i) { hoja.setColumnWidth(i + 1, ancho); });
    hoja.getRange(2, PCOL.CATEGORIA, hoja.getMaxRows() - 1, 1).setDataValidation(
      SpreadsheetApp.newDataValidation().requireValueInList(obtenerCategorias_(), true).setAllowInvalid(true).build());

    const p = {
      id: ss.getId(),
      nombre: nombre,
      carpetaId: carpeta.getId(),
      estado: 'abierto',
      creado: new Date().toISOString(),
      cerrado: null,
      tickets: 0,
      total: 0,
    };
    guardarProyecto_(p);
    props_().setProperty('ULTIMO_PROYECTO', p.id);
    return { proyecto: p.id, lista: listarProyectos() };
  } finally {
    lock.releaseLock();
  }
}

/**
 * Cierra un proyecto: calcula el total, crea la pestaña "Informe" en su hoja
 * y un PDF del informe en su carpeta, y lo pasa al histórico.
 */
function cerrarProyecto(id, opciones) {
  const firmar = !opciones || opciones.firmar !== false;
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const p = obtenerProyecto_(id);
    if (p.estado === 'cerrado') throw new Error('Este proyecto ya está cerrado.');

    const ss = SpreadsheetApp.openById(p.id);
    const datos = leerTicketsProyecto_(ss);
    datos.jornadas = leerJornadas_(ss);
    datos.cobrar = redondear_(datos.total + datos.jornadas.importe);
    ampliarPeriodo_(datos);
    const ahora = new Date();

    const firmante = firmar ? leerFirmante_() : { nombre: '', dni: '', blob: null };
    crearPestanaInforme_(ss, p, datos, ahora, firmante);

    // Si se había cerrado antes (y se reabrió), se sustituye el informe anterior.
    if (p.informeId) {
      try { DriveApp.getFileById(p.informeId).setTrashed(true); } catch (e) { /* ya no existe */ }
    }
    const pdf = carpetaProyecto_(p).createFile(crearInformePdf_(p, datos, ahora, firmante));

    p.estado = 'cerrado';
    p.cerrado = ahora.toISOString();
    p.tickets = datos.tickets.length;
    p.total = datos.total;
    p.km = datos.jornadas.km;
    p.importeKm = datos.jornadas.importe;
    p.horas = datos.jornadas.horas;
    p.jornadas = datos.jornadas.lista.length;
    p.desde = datos.desde;
    p.hasta = datos.hasta;
    p.informeId = pdf.getId();
    p.informeUrl = pdf.getUrl();
    guardarProyecto_(p);
    if (props_().getProperty('ULTIMO_PROYECTO') === id) props_().deleteProperty('ULTIMO_PROYECTO');

    return {
      nombre: p.nombre,
      total: datos.cobrar,
      tickets: p.tickets,
      informeUrl: p.informeUrl,
      hojaUrl: ss.getUrl(),
      lista: listarProyectos(),
    };
  } finally {
    lock.releaseLock();
  }
}

/** Recupera un proyecto del histórico: vuelve a aparecer en el desplegable. */
function reabrirProyecto(id) {
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const p = obtenerProyecto_(id);
    if (p.estado !== 'cerrado') throw new Error('Solo se pueden reabrir proyectos cerrados.');
    const repetido = leerProyectos_().some(function (o) {
      return o.id !== p.id && o.estado === 'abierto' && normalizar_(o.nombre) === normalizar_(p.nombre);
    });
    if (repetido) throw new Error('Ya hay un proyecto activo con el nombre «' + p.nombre + '».');
    p.estado = 'abierto';
    guardarProyecto_(p);
    return listarProyectos();
  } finally {
    lock.releaseLock();
  }
}

/* ---------------- Jornadas: horario y kilometraje ---------------- */

const PESTANA_JORNADAS = 'Jornadas';
const J_CAB = ['Fecha', 'Inicio', 'Pausa', 'Continúa', 'Fin', 'Horas', 'Origen', 'Destino', 'Km', '€/km', 'Importe km', 'Notas', 'ID'];
const JC = { FECHA: 1, INICIO: 2, PAUSA: 3, CONTINUA: 4, FIN: 5, HORAS: 6, ORIGEN: 7, DESTINO: 8, KM: 9, PRECIO: 10, IMPORTE: 11, NOTAS: 12, ID: 13 };

function precioKm_() {
  const v = Number(props_().getProperty('PRECIO_KM'));
  return isNaN(v) || !props_().getProperty('PRECIO_KM') ? 0.26 : v;
}

function hojaJornadas_(ss, crear) {
  let h = ss.getSheetByName(PESTANA_JORNADAS);
  if (!h && crear) {
    h = ss.insertSheet(PESTANA_JORNADAS);
    h.getRange(1, 1, 1, J_CAB.length).setValues([J_CAB]).setFontWeight('bold').setBackground('#e6f4ea');
    h.setFrozenRows(1);
    h.getRange('A2:A').setNumberFormat('dd/mm/yyyy');
    h.getRange('B2:E').setNumberFormat('@');
    h.getRange('F2:F').setNumberFormat('0.00');
    h.getRange('G2:H').setNumberFormat('@');
    h.getRange('I2:I').setNumberFormat('0.0');
    h.getRange('J2:J').setNumberFormat('0.00 [$€-C0A]');
    h.getRange('K2:K').setNumberFormat(FORMATO_EUROS);
    h.getRange('L2:M').setNumberFormat('@');
    h.setTabColor('#188038');
    h.hideColumns(JC.ID);
  }
  return h;
}

function minutos_(hhmm) {
  const m = String(hhmm || '').match(/^(\d{1,2}):(\d{2})$/);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

/** Horas trabajadas (decimal) = fin - inicio - pausa. Null si falta inicio o fin. */
function calcularHoras_(j) {
  const ini = minutos_(j.inicio), fin = minutos_(j.fin);
  if (ini == null || fin == null) return null;
  let total = fin - ini;
  if (total < 0) total += 1440;
  const pa = minutos_(j.pausa), co = minutos_(j.continua);
  if (pa != null && co != null) {
    let pausa = co - pa;
    if (pausa < 0) pausa += 1440;
    total -= pausa;
  }
  return Math.max(0, Math.round(total / 60 * 100) / 100);
}

function horasTexto_(h) {
  if (!h) return '';
  const min = Math.round(h * 60);
  return Math.floor(min / 60) + ' h' + (min % 60 ? ' ' + pad2_(min % 60) + ' min' : '');
}
function numeroTexto_(n) { return String(Math.round((n || 0) * 10) / 10).replace('.', ','); }
function horarioTexto_(j) {
  if (!j.inicio && !j.fin) return '';
  let t = (j.inicio || '?') + '–' + (j.fin || '?');
  if (j.pausa && j.continua) t += ' (pausa ' + j.pausa + '–' + j.continua + ')';
  return t;
}
function trayectoTexto_(j) {
  return [j.origen, j.destino].filter(Boolean).join(' → ');
}

/** Lee la pestaña Jornadas: lista y totales. */
function leerJornadas_(ss) {
  const h = hojaJornadas_(ss, false);
  const res = { lista: [], km: 0, importe: 0, horas: 0 };
  if (!h || h.getLastRow() < 2) return res;
  const tz = Session.getScriptTimeZone();
  const texto = function (v) { return v instanceof Date ? Utilities.formatDate(v, tz, 'HH:mm') : String(v || ''); };
  h.getRange(2, 1, h.getLastRow() - 1, J_CAB.length).getValues().forEach(function (v) {
    if (!v[JC.ID - 1]) return;
    const j = {
      id: String(v[JC.ID - 1]),
      fecha: v[JC.FECHA - 1] instanceof Date ? v[JC.FECHA - 1] : null,
      inicio: texto(v[JC.INICIO - 1]), pausa: texto(v[JC.PAUSA - 1]),
      continua: texto(v[JC.CONTINUA - 1]), fin: texto(v[JC.FIN - 1]),
      horas: Number(v[JC.HORAS - 1]) || 0,
      origen: String(v[JC.ORIGEN - 1] || ''), destino: String(v[JC.DESTINO - 1] || ''),
      km: Number(v[JC.KM - 1]) || 0, precioKm: Number(v[JC.PRECIO - 1]) || 0,
      importe: Number(v[JC.IMPORTE - 1]) || 0,
      notas: String(v[JC.NOTAS - 1] || ''),
    };
    res.lista.push(j);
    res.km += j.km;
    res.importe += j.importe;
    res.horas += j.horas;
  });
  res.lista.sort(function (a, b) { return (a.fecha ? a.fecha.getTime() : 0) - (b.fecha ? b.fecha.getTime() : 0); });
  res.km = Math.round(res.km * 10) / 10;
  res.importe = redondear_(res.importe);
  res.horas = Math.round(res.horas * 100) / 100;
  return res;
}

/** Amplía el periodo del informe con las fechas de las jornadas. */
function ampliarPeriodo_(d) {
  const fechas = d.tickets.filter(function (t) { return t.fecha; }).map(function (t) { return t.fecha; })
    .concat(d.jornadas.lista.filter(function (j) { return j.fecha; }).map(function (j) { return j.fecha; }))
    .sort(function (a, b) { return a - b; });
  if (fechas.length) {
    d.desde = d.fmt(fechas[0]);
    d.hasta = d.fmt(fechas[fechas.length - 1]);
  }
}

function actualizarTotalesJornadas_(p, ss) {
  const J = leerJornadas_(ss);
  p.km = J.km;
  p.importeKm = J.importe;
  p.horas = J.horas;
  p.jornadas = J.lista.length;
  guardarProyecto_(p);
  return J;
}

/** Jornadas de un proyecto, para la app. */
function listarJornadas(proyectoId) {
  const p = obtenerProyecto_(proyectoId);
  const J = leerJornadas_(SpreadsheetApp.openById(p.id));
  const tz = Session.getScriptTimeZone();
  return {
    proyecto: { id: p.id, nombre: p.nombre, estado: p.estado },
    precioKm: precioKm_(),
    km: J.km, importe: J.importe, horas: J.horas,
    jornadas: J.lista.map(function (j) {
      return {
        id: j.id,
        fecha: j.fecha ? Utilities.formatDate(j.fecha, tz, 'yyyy-MM-dd') : '',
        inicio: j.inicio, pausa: j.pausa, continua: j.continua, fin: j.fin,
        horas: j.horas, origen: j.origen, destino: j.destino,
        km: j.km, precioKm: j.precioKm, importe: j.importe, notas: j.notas,
      };
    }).reverse(),
  };
}

/**
 * Crea o actualiza una jornada (si trae id). Se puede guardar a medias:
 * por ejemplo solo con la hora de inicio, e ir completándola durante el día.
 */
function guardarJornada(proyectoId, j) {
  const lock = LockService.getScriptLock();
  lock.waitLock(60000);
  try {
    const p = obtenerProyecto_(proyectoId);
    if (p.estado !== 'abierto') throw new Error('El proyecto tiene que estar abierto para añadir jornadas.');

    const m = String(j.fecha || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) throw new Error('Indica la fecha de la jornada.');
    const horas = {};
    ['inicio', 'pausa', 'continua', 'fin'].forEach(function (k) {
      const v = String(j[k] || '').trim().slice(0, 5);
      if (v && !/^([01]\d|2[0-3]):[0-5]\d$/.test(v)) throw new Error('La hora de «' + k + '» no es válida.');
      horas[k] = v;
    });
    if (horas.continua && !horas.pausa) throw new Error('Si pones «Continúa», pon también la hora de la pausa.');
    const km = String(j.km || '').trim() ? aNumero_(String(j.km)) : 0;
    if (km == null || km < 0 || km > 5000) throw new Error('Los km no son válidos.');
    const precio = String(j.precioKm || '').trim() ? aNumero_(String(j.precioKm)) : precioKm_();
    if (precio == null || precio < 0 || precio > 5) throw new Error('El precio por km no es válido.');
    if (!horas.inicio && !km) throw new Error('Pon al menos la hora de inicio o los km.');

    const datosHoras = calcularHoras_(horas);
    const fila = [
      new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])),
      horas.inicio, horas.pausa, horas.continua, horas.fin,
      datosHoras == null ? '' : datosHoras,
      String(j.origen || '').trim().slice(0, 120), String(j.destino || '').trim().slice(0, 120),
      km || '', km ? precio : '', km ? redondear_(km * precio) : '',
      String(j.notas || '').trim().slice(0, 300),
      String(j.id || '').replace(/[^\w-]/g, '').slice(0, 64) || Utilities.getUuid(),
    ];

    const ss = SpreadsheetApp.openById(p.id);
    const h = hojaJornadas_(ss, true);
    let destino = -1;
    if (j.id && h.getLastRow() > 1) {
      const ids = h.getRange(2, JC.ID, h.getLastRow() - 1, 1).getValues();
      for (let i = 0; i < ids.length; i++) if (String(ids[i][0]) === String(j.id)) { destino = i + 2; break; }
    }
    // Si no existe, se crea con ese id (así reintentar tras un corte no duplica).
    if (destino < 0) destino = h.getLastRow() + 1;
    h.getRange(destino, 1, 1, J_CAB.length).setValues([fila]);
    SpreadsheetApp.flush();
    actualizarTotalesJornadas_(p, ss);
    return { id: fila[JC.ID - 1], detalle: listarJornadas(proyectoId), lista: listarProyectos() };
  } finally {
    lock.releaseLock();
  }
}

function borrarJornada(proyectoId, id) {
  const lock = LockService.getScriptLock();
  lock.waitLock(60000);
  try {
    const p = obtenerProyecto_(proyectoId);
    if (p.estado !== 'abierto') throw new Error('El proyecto tiene que estar abierto para borrar jornadas.');
    const ss = SpreadsheetApp.openById(p.id);
    const h = hojaJornadas_(ss, false);
    if (h && h.getLastRow() > 1) {
      const ids = h.getRange(2, JC.ID, h.getLastRow() - 1, 1).getValues();
      for (let i = 0; i < ids.length; i++) if (String(ids[i][0]) === String(id)) { h.deleteRow(i + 2); break; }
    }
    actualizarTotalesJornadas_(p, ss);
    return { detalle: listarJornadas(proyectoId), lista: listarProyectos() };
  } finally {
    lock.releaseLock();
  }
}

/* ---------------- Borrar y recuperar ---------------- */

const PESTANA_BORRADOS = 'Tickets borrados';

function leerCarpetaId_(id) { return obtenerProyecto_(id).carpetaId; }

/** Tickets de un proyecto (activos y borrados), para la lista de la app. */
function listarTicketsProyecto(id) {
  const p = obtenerProyecto_(id);
  const ss = SpreadsheetApp.openById(p.id);
  const tz = Session.getScriptTimeZone();
  const leer = function (hoja, conFechaBorrado) {
    if (!hoja || hoja.getLastRow() < 2) return [];
    const n = hoja.getLastRow() - 1;
    const valores = hoja.getRange(2, 1, n, P_NCOLS + 1).getValues();
    const enlaces = hoja.getRange(2, PCOL.COMERCIO, n, 1).getRichTextValues();
    const lista = [];
    valores.forEach(function (v, i) {
      const url = enlaces[i][0] ? enlaces[i][0].getLinkUrl() : null;
      const idTicket = extraerIdArchivo_(url);
      if (!idTicket) return;
      lista.push({
        id: idTicket,
        fecha: v[0] instanceof Date ? Utilities.formatDate(v[0], tz, 'dd/MM/yyyy') : String(v[0]),
        hora: v[1] instanceof Date ? Utilities.formatDate(v[1], tz, 'HH:mm') : String(v[1]),
        comercio: String(v[2]),
        categoria: String(v[3]),
        importe: Number(v[4]) || 0,
        url: url,
        borrado: conFechaBorrado && v[5] instanceof Date ? Utilities.formatDate(v[5], tz, 'dd/MM/yyyy') : null,
      });
    });
    return lista.reverse();
  };
  return {
    proyecto: { id: p.id, nombre: p.nombre, estado: p.estado, tickets: p.tickets || 0, total: p.total || 0,
      hojaUrl: 'https://docs.google.com/spreadsheets/d/' + p.id + '/edit' },
    tickets: leer(ss.getSheetByName(CONFIG.NOMBRE_PESTANA) || ss.getSheets()[0], false),
    borrados: leer(ss.getSheetByName(PESTANA_BORRADOS), true),
  };
}

/** Busca la fila de un ticket (por el id de su PDF) en una hoja. */
function filaDeTicket_(hoja, col, idTicket) {
  if (!hoja || hoja.getLastRow() < 2) return -1;
  const enlaces = hoja.getRange(2, col, hoja.getLastRow() - 1, 1).getRichTextValues();
  for (let i = 0; i < enlaces.length; i++) {
    const url = enlaces[i][0] ? enlaces[i][0].getLinkUrl() : null;
    if (url && extraerIdArchivo_(url) === idTicket) return i + 2;
  }
  return -1;
}

/** Mueve una fila (valores + enlace del comercio) de una hoja a otra. */
function moverFila_(origen, fila, destino, extra) {
  const valores = origen.getRange(fila, 1, 1, P_NCOLS).getValues()[0];
  const enlace = origen.getRange(fila, PCOL.COMERCIO).getRichTextValue();
  const filaDestino = destino.getLastRow() + 1;
  const fila5 = valores.slice(0, P_NCOLS).concat(extra === undefined ? [] : [extra]);
  destino.getRange(filaDestino, 1, 1, fila5.length).setValues([fila5]);
  if (enlace) destino.getRange(filaDestino, PCOL.COMERCIO).setRichTextValue(enlace);
  origen.deleteRow(fila);
  return valores;
}

function marcarEnRegistro_(idTicket, estado) {
  const hoja = obtenerHoja_();
  const fila = filaDeTicket_(hoja, COL.COMERCIO, idTicket);
  if (fila > 0) hoja.getRange(fila, COL.ESTADO).setValue(estado);
}

function pestanaBorrados_(ss) {
  let h = ss.getSheetByName(PESTANA_BORRADOS);
  if (!h) {
    h = ss.insertSheet(PESTANA_BORRADOS);
    h.getRange(1, 1, 1, P_NCOLS + 1).setValues([P_CABECERAS.concat(['Borrado el'])])
      .setFontWeight('bold').setBackground('#fce8e6');
    h.setFrozenRows(1);
    h.getRange('A2:A').setNumberFormat('dd/mm/yyyy');
    h.getRange('B2:D').setNumberFormat('@');
    h.getRange('E2:E').setNumberFormat(FORMATO_EUROS);
    h.getRange('F2:F').setNumberFormat('dd/mm/yyyy');
    h.setTabColor('#d93025');
  }
  return h;
}

/** Borra un ticket de un proyecto activo: PDF y foto a la papelera; la fila pasa a "Tickets borrados". */
function borrarTicket(proyectoId, idTicket) {
  const lock = LockService.getScriptLock();
  lock.waitLock(60000);
  try {
    const p = obtenerProyecto_(proyectoId);
    if (p.estado !== 'abierto') throw new Error('Para borrar tickets, el proyecto tiene que estar abierto. Reábrelo desde Histórico.');
    const ss = SpreadsheetApp.openById(p.id);
    const hoja = ss.getSheetByName(CONFIG.NOMBRE_PESTANA) || ss.getSheets()[0];
    const fila = filaDeTicket_(hoja, PCOL.COMERCIO, idTicket);
    if (fila < 0) throw new Error('No encuentro ese ticket en la hoja del proyecto.');

    const url = hoja.getRange(fila, PCOL.COMERCIO).getRichTextValue().getLinkUrl();
    const foto = archivoFotoDeTicket_(url);
    const valores = moverFila_(hoja, fila, pestanaBorrados_(ss), new Date());
    try { DriveApp.getFileById(idTicket).setTrashed(true); } catch (e) { /* ya no estaba */ }
    if (foto) try { foto.setTrashed(true); } catch (e) { /* ignorar */ }
    marcarEnRegistro_(idTicket, 'Borrado');

    p.tickets = Math.max(0, (p.tickets || 0) - 1);
    p.total = redondear_((p.total || 0) - (Number(valores[PCOL.IMPORTE - 1]) || 0));
    guardarProyecto_(p);
    return { detalle: listarTicketsProyecto(proyectoId), lista: listarProyectos() };
  } finally {
    lock.releaseLock();
  }
}

/** Recupera un ticket borrado (si su PDF sigue en la papelera de Drive). */
function recuperarTicket(proyectoId, idTicket) {
  const lock = LockService.getScriptLock();
  lock.waitLock(60000);
  try {
    const p = obtenerProyecto_(proyectoId);
    if (p.estado !== 'abierto') throw new Error('Para recuperar tickets, el proyecto tiene que estar abierto.');
    const ss = SpreadsheetApp.openById(p.id);
    const borrados = ss.getSheetByName(PESTANA_BORRADOS);
    const fila = filaDeTicket_(borrados, PCOL.COMERCIO, idTicket);
    if (fila < 0) throw new Error('No encuentro ese ticket entre los borrados.');

    let pdf;
    try {
      pdf = DriveApp.getFileById(idTicket);
      pdf.setTrashed(false);
    } catch (e) {
      throw new Error('El PDF de este ticket ya no está en la papelera de Drive (se vacía a los 30 días). No se puede recuperar.');
    }
    const foto = archivoFotoDeTicket_(pdf.getUrl());
    if (foto) try { foto.setTrashed(false); } catch (e) { /* ignorar */ }

    const hoja = ss.getSheetByName(CONFIG.NOMBRE_PESTANA) || ss.getSheets()[0];
    const valores = moverFila_(borrados, fila, hoja);
    marcarEnRegistro_(idTicket, '');

    p.tickets = (p.tickets || 0) + 1;
    p.total = redondear_((p.total || 0) + (Number(valores[PCOL.IMPORTE - 1]) || 0));
    guardarProyecto_(p);
    return { detalle: listarTicketsProyecto(proyectoId), lista: listarProyectos() };
  } finally {
    lock.releaseLock();
  }
}

/** Marca en el registro todos los tickets de un proyecto (por nombre). */
function marcarProyectoEnRegistro_(nombre, de, a) {
  const hoja = obtenerHoja_();
  const n = hoja.getLastRow() - 1;
  if (n < 1) return;
  const rango = hoja.getRange(2, COL.PROYECTO, n, COL.ESTADO - COL.PROYECTO + 1);
  const valores = rango.getValues();
  let cambios = false;
  valores.forEach(function (v) {
    const estado = String(v[COL.ESTADO - COL.PROYECTO]);
    if (String(v[0]) === nombre && estado === de) { v[COL.ESTADO - COL.PROYECTO] = a; cambios = true; }
  });
  if (cambios) rango.setValues(valores);
}

/** Borra un proyecto: su carpeta (hoja, PDF, fotos e informe) va a la papelera de Drive. */
function borrarProyecto(id) {
  const lock = LockService.getScriptLock();
  lock.waitLock(60000);
  try {
    const p = obtenerProyecto_(id);
    if (p.estado === 'borrado') throw new Error('Este proyecto ya está borrado.');
    try {
      DriveApp.getFolderById(p.carpetaId).setTrashed(true);
    } catch (e) {
      try { DriveApp.getFileById(p.id).setTrashed(true); } catch (x) { /* ya no existe */ }
    }
    marcarProyectoEnRegistro_(p.nombre, '', 'Proyecto borrado');
    p.estadoPrevio = p.estado;
    p.estado = 'borrado';
    p.borrado = new Date().toISOString();
    guardarProyecto_(p);
    if (props_().getProperty('ULTIMO_PROYECTO') === id) props_().deleteProperty('ULTIMO_PROYECTO');
    return listarProyectos();
  } finally {
    lock.releaseLock();
  }
}

/** Recupera un proyecto borrado mientras su carpeta siga en la papelera de Drive. */
function recuperarProyecto(id) {
  const lock = LockService.getScriptLock();
  lock.waitLock(60000);
  try {
    const p = obtenerProyecto_(id);
    if (p.estado !== 'borrado') throw new Error('Este proyecto no está borrado.');
    const destino = p.estadoPrevio === 'abierto' ? 'abierto' : 'cerrado';
    if (destino === 'abierto') {
      const repetido = leerProyectos_().some(function (o) {
        return o.id !== p.id && o.estado === 'abierto' && normalizar_(o.nombre) === normalizar_(p.nombre);
      });
      if (repetido) throw new Error('Ya hay un proyecto activo con el nombre «' + p.nombre + '». Cámbiale el nombre a uno de los dos.');
    }
    try {
      DriveApp.getFolderById(p.carpetaId).setTrashed(false);
      DriveApp.getFileById(p.id).setTrashed(false);
    } catch (e) {
      throw new Error('La carpeta de este proyecto ya no está en la papelera de Drive (se vacía a los 30 días). No se puede recuperar.');
    }
    marcarProyectoEnRegistro_(p.nombre, 'Proyecto borrado', '');
    p.estado = destino;
    delete p.borrado;
    delete p.estadoPrevio;
    guardarProyecto_(p);
    return listarProyectos();
  } finally {
    lock.releaseLock();
  }
}

/** Quita de la lista un proyecto borrado que ya no se puede recuperar. */
function olvidarProyecto(id) {
  const p = obtenerProyecto_(id);
  if (p.estado !== 'borrado') throw new Error('Solo se pueden quitar proyectos borrados.');
  props_().deleteProperty(PREFIJO_PROYECTO + id);
  return listarProyectos();
}

function leerProyectos_() {
  const todas = props_().getProperties();
  return Object.keys(todas)
    .filter(function (k) { return k.indexOf(PREFIJO_PROYECTO) === 0; })
    .map(function (k) { try { return JSON.parse(todas[k]); } catch (e) { return null; } })
    .filter(Boolean);
}

function obtenerProyecto_(id) {
  const v = props_().getProperty(PREFIJO_PROYECTO + id);
  if (!v) throw new Error('No encuentro ese proyecto.');
  return JSON.parse(v);
}

function guardarProyecto_(p) {
  props_().setProperty(PREFIJO_PROYECTO + p.id, JSON.stringify(p));
}

function carpetaProyecto_(p) {
  try {
    const c = DriveApp.getFolderById(p.carpetaId);
    if (!c.isTrashed()) return c;
  } catch (e) { /* se recrea */ }
  const c = obtenerSubcarpeta_(obtenerCarpetaRaiz_(), limpiarNombre_(p.nombre));
  p.carpetaId = c.getId();
  guardarProyecto_(p);
  return c;
}

function hojaProyecto_(p) {
  let ss;
  try {
    ss = SpreadsheetApp.openById(p.id);
  } catch (e) {
    throw new Error('No encuentro la hoja del proyecto «' + p.nombre + '». ¿La has borrado?');
  }
  return ss.getSheetByName(CONFIG.NOMBRE_PESTANA) || ss.getSheets()[0];
}

/** Lee los tickets de la hoja del proyecto y calcula totales. */
function leerTicketsProyecto_(ss) {
  const hoja = ss.getSheetByName(CONFIG.NOMBRE_PESTANA) || ss.getSheets()[0];
  const n = hoja.getLastRow() - 1;
  const tz = Session.getScriptTimeZone();
  const tickets = [];
  if (n > 0) {
    const valores = hoja.getRange(2, 1, n, P_NCOLS).getValues();
    const enlaces = hoja.getRange(2, PCOL.COMERCIO, n, 1).getRichTextValues();
    valores.forEach(function (v, i) {
      const importe = Number(v[PCOL.IMPORTE - 1]);
      if (!v[PCOL.COMERCIO - 1] && !importe) return;
      const fecha = v[PCOL.FECHA - 1];
      const hora = v[PCOL.HORA - 1];
      tickets.push({
        fecha: fecha instanceof Date ? fecha : null,
        hora: hora instanceof Date ? Utilities.formatDate(hora, tz, 'HH:mm') : String(hora),
        comercio: String(v[PCOL.COMERCIO - 1]),
        categoria: String(v[PCOL.CATEGORIA - 1]) || 'Sin categoría',
        importe: isNaN(importe) ? 0 : importe,
        url: enlaces[i][0] ? enlaces[i][0].getLinkUrl() : null,
      });
    });
  }
  tickets.sort(function (a, b) { return (a.fecha ? a.fecha.getTime() : 0) - (b.fecha ? b.fecha.getTime() : 0); });

  const porCat = {};
  let total = 0;
  tickets.forEach(function (t) {
    total += t.importe;
    porCat[t.categoria] = (porCat[t.categoria] || 0) + t.importe;
  });
  const fechas = tickets.filter(function (t) { return t.fecha; }).map(function (t) { return t.fecha; });
  const fmt = function (d) { return Utilities.formatDate(d, tz, 'dd/MM/yyyy'); };
  return {
    tickets: tickets,
    total: redondear_(total),
    porCategoria: Object.keys(porCat).map(function (k) { return { nombre: k, total: redondear_(porCat[k]) }; })
      .sort(function (a, b) { return b.total - a.total; }),
    desde: fechas.length ? fmt(fechas[0]) : null,
    hasta: fechas.length ? fmt(fechas[fechas.length - 1]) : null,
    fmt: fmt,
  };
}

/** Pestaña "Informe" con valores fijos (sin fórmulas): resumen + detalle. */
function crearPestanaInforme_(ss, p, d, ahora, firmante) {
  const anterior = ss.getSheetByName(NOMBRE_INFORME);
  if (anterior) ss.deleteSheet(anterior);
  const h = ss.insertSheet(NOMBRE_INFORME, 0);

  h.getRange('A1').setValue('Informe de gastos').setFontSize(16).setFontWeight('bold');
  h.getRange('A2').setValue(p.nombre).setFontSize(13).setFontWeight('bold').setFontColor('#3949ab');
  const J = d.jornadas || { lista: [], km: 0, importe: 0, horas: 0 };
  h.getRange('A4:B10').setValues([
    ['Periodo', d.desde ? d.desde + ' – ' + d.hasta : '—'],
    ['Fecha de cierre', d.fmt(ahora)],
    ['Nº de tickets', d.tickets.length],
    ['Total tickets', d.total],
    ['Kilometraje (' + numeroTexto_(J.km) + ' km)', J.importe],
    ['Horas trabajadas', horasTexto_(J.horas)],
    ['TOTAL A COBRAR', d.cobrar != null ? d.cobrar : d.total],
  ]);
  h.getRange('A4:A10').setFontWeight('bold');
  h.getRange('B7:B8').setNumberFormat(FORMATO_EUROS);
  h.getRange('B10').setNumberFormat(FORMATO_EUROS).setFontWeight('bold').setFontSize(13);
  h.getRange('A10:B10').setBackground('#e8eaf6');

  let fila = 12;
  h.getRange(fila, 1, 1, 2).setValues([['Categoría', 'Total']]).setFontWeight('bold').setBackground('#e8f0fe');
  fila++;
  if (d.porCategoria.length) {
    h.getRange(fila, 1, d.porCategoria.length, 2)
      .setValues(d.porCategoria.map(function (c) { return [c.nombre, c.total]; }));
    h.getRange(fila, 2, d.porCategoria.length, 1).setNumberFormat(FORMATO_EUROS);
    fila += d.porCategoria.length;
  }

  fila += 1;
  h.getRange(fila, 1).setValue('Detalle de tickets').setFontWeight('bold').setFontSize(12);
  fila++;
  h.getRange(fila, 1, 1, 5).setValues([['Fecha', 'Hora', 'Comercio', 'Categoría', 'Importe']])
    .setFontWeight('bold').setBackground('#e8f0fe');
  fila++;
  if (d.tickets.length) {
    const inicio = fila;
    h.getRange(inicio, 1, d.tickets.length, 5).setValues(d.tickets.map(function (t) {
      return [t.fecha || '', t.hora, t.comercio, t.categoria, t.importe];
    }));
    h.getRange(inicio, 1, d.tickets.length, 1).setNumberFormat('dd/mm/yyyy');
    h.getRange(inicio, 2, d.tickets.length, 1).setNumberFormat('@');
    h.getRange(inicio, 5, d.tickets.length, 1).setNumberFormat(FORMATO_EUROS);
    const ricos = d.tickets.map(function (t) {
      const b = SpreadsheetApp.newRichTextValue().setText(t.comercio || ' ');
      if (t.url) b.setLinkUrl(t.url);
      return [b.build()];
    });
    h.getRange(inicio, 3, d.tickets.length, 1).setRichTextValues(ricos);
    fila += d.tickets.length;
  }
  h.getRange(fila, 4, 1, 2).setValues([['TOTAL', d.total]]).setFontWeight('bold').setBackground('#e8eaf6');
  h.getRange(fila, 5).setNumberFormat(FORMATO_EUROS);

  if (J.lista.length) {
    fila += 2;
    h.getRange(fila, 1).setValue('Jornadas y kilometraje').setFontWeight('bold').setFontSize(12);
    fila++;
    const cab = ['Fecha', 'Horario', 'Horas', 'Trayecto', 'Km', 'Importe km'];
    h.getRange(fila, 1, 1, cab.length).setValues([cab]).setFontWeight('bold').setBackground('#e8f0fe');
    fila++;
    h.getRange(fila, 1, J.lista.length, cab.length).setValues(J.lista.map(function (j) {
      return [j.fecha || '', horarioTexto_(j), horasTexto_(j.horas), trayectoTexto_(j), j.km || '', j.importe || ''];
    }));
    h.getRange(fila, 1, J.lista.length, 1).setNumberFormat('dd/mm/yyyy');
    h.getRange(fila, 6, J.lista.length, 1).setNumberFormat(FORMATO_EUROS);
    fila += J.lista.length;
    h.getRange(fila, 2, 1, 5).setValues([['TOTAL', horasTexto_(J.horas), '', J.km, J.importe]])
      .setFontWeight('bold').setBackground('#e8eaf6');
    h.getRange(fila, 6).setNumberFormat(FORMATO_EUROS);
  }

  // Presentado por (nombre, DNI y firma)
  fila += 2;
  h.getRange(fila, 1).setValue('Presentado por').setFontWeight('bold').setFontSize(12);
  h.getRange(fila + 1, 1, 3, 2).setValues([
    ['Nombre y apellidos', firmante.nombre || ''],
    ['DNI', firmante.dni || ''],
    ['Fecha', d.fmt(ahora)],
  ]);
  h.getRange(fila + 1, 1, 3, 1).setFontWeight('bold');
  h.getRange(fila + 4, 1).setValue('Firma').setFontWeight('bold');
  if (firmante.blob) {
    try {
      const img = h.insertImage(firmante.blob, 2, fila + 4);
      const escala = Math.min(1, 220 / img.getWidth(), 90 / img.getHeight());
      img.setWidth(Math.round(img.getWidth() * escala)).setHeight(Math.round(img.getHeight() * escala));
      h.setRowHeight(fila + 4, 95);
    } catch (e) {
      console.warn('No se pudo insertar la firma en la hoja: ' + e);
    }
  }

  [110, 110, 240, 160, 110].forEach(function (ancho, i) { h.setColumnWidth(i + 1, ancho); });
  ss.setActiveSheet(h);
}

/** PDF del informe para presentar (resumen, desglose y detalle con enlaces). */
function crearInformePdf_(p, d, ahora, firmante) {
  const titulo = 'Informe - ' + limpiarNombre_(p.nombre) + ' - ' +
    Utilities.formatDate(ahora, Session.getScriptTimeZone(), 'yyyy-MM-dd');
  const doc = DocumentApp.create(titulo);
  const docId = doc.getId();
  const euros = function (n) { return n.toFixed(2).replace('.', ',').replace(/\B(?=(\d{3})+(?!\d))/g, '.') + ' €'; };
  try {
    const cuerpo = doc.getBody();
    cuerpo.setMarginTop(48).setMarginBottom(48).setMarginLeft(54).setMarginRight(54);

    const cabecera = cuerpo.getParagraphs()[0];
    cabecera.setText('Informe de gastos');
    cabecera.setHeading(DocumentApp.ParagraphHeading.HEADING1);
    cuerpo.appendParagraph(p.nombre).setHeading(DocumentApp.ParagraphHeading.HEADING2);

    [
      'Periodo: ' + (d.desde ? d.desde + ' – ' + d.hasta : '—'),
      'Fecha de cierre: ' + d.fmt(ahora),
      'Número de tickets: ' + d.tickets.length,
    ].forEach(function (linea) { cuerpo.appendParagraph(linea); });

    const J = d.jornadas || { lista: [], km: 0, importe: 0, horas: 0 };
    if (J.lista.length) {
      [
        'Total tickets: ' + euros(d.total),
        'Kilometraje: ' + numeroTexto_(J.km) + ' km · ' + euros(J.importe),
        'Horas trabajadas: ' + horasTexto_(J.horas) + ' en ' + J.lista.length + (J.lista.length === 1 ? ' jornada' : ' jornadas'),
      ].forEach(function (linea) { cuerpo.appendParagraph(linea); });
    }

    const total = cuerpo.appendParagraph('Total a cobrar: ' + euros(d.cobrar != null ? d.cobrar : d.total));
    total.setSpacingBefore(10);
    total.setSpacingAfter(14);
    total.editAsText().setBold(true).setFontSize(16);

    if (d.porCategoria.length) {
      cuerpo.appendParagraph('Desglose por categoría').setHeading(DocumentApp.ParagraphHeading.HEADING3);
      const filasCat = [['Categoría', 'Total']].concat(d.porCategoria.map(function (c) { return [c.nombre, euros(c.total)]; }));
      estilarTabla_(cuerpo.appendTable(filasCat), [300, 140], [1]);
    }

    cuerpo.appendParagraph('Detalle de tickets').setHeading(DocumentApp.ParagraphHeading.HEADING3);
    if (d.tickets.length) {
      const filas = [['Nº', 'Fecha', 'Comercio', 'Categoría', 'Importe']].concat(d.tickets.map(function (t, i) {
        return [String(i + 1), t.fecha ? d.fmt(t.fecha) : '', t.comercio || ' ', t.categoria, euros(t.importe)];
      }));
      filas.push(['', '', '', 'TOTAL', euros(d.total)]);
      const tabla = cuerpo.appendTable(filas);
      estilarTabla_(tabla, [30, 70, 175, 105, 80], [0, 4]);
      tabla.getRow(filas.length - 1).editAsText().setBold(true);
      const nota = cuerpo.appendParagraph('La foto de cada ticket está en el anexo, al final del informe, con el mismo número.');
      nota.editAsText().setFontSize(9).setForegroundColor('#5f6368');
    } else {
      cuerpo.appendParagraph('Este proyecto no tiene tickets.');
    }

    if (J.lista.length) {
      cuerpo.appendParagraph('Jornadas y kilometraje').setHeading(DocumentApp.ParagraphHeading.HEADING3);
      const filasJ = [['Fecha', 'Horario', 'Horas', 'Trayecto', 'Km', 'Importe']].concat(J.lista.map(function (j) {
        return [j.fecha ? d.fmt(j.fecha) : '', horarioTexto_(j) || '—', horasTexto_(j.horas) || '—',
          trayectoTexto_(j) || '—', j.km ? numeroTexto_(j.km) : '—', j.importe ? euros(j.importe) : '—'];
      }));
      filasJ.push(['', 'TOTAL', horasTexto_(J.horas), '', numeroTexto_(J.km), euros(J.importe)]);
      const tablaJ = cuerpo.appendTable(filasJ);
      estilarTabla_(tablaJ, [62, 118, 52, 130, 40, 62], [2, 4, 5]);
      tablaJ.getRow(filasJ.length - 1).editAsText().setBold(true);
      const precios = J.lista.map(function (j) { return j.precioKm; }).filter(function (x) { return x; });
      if (precios.length) {
        const nota = cuerpo.appendParagraph('Kilometraje calculado a ' + euros(precios[0]) + '/km' +
          (precios.some(function (x) { return x !== precios[0]; }) ? ' (ver precio de cada jornada en la hoja)' : '') + '.');
        nota.editAsText().setFontSize(9).setForegroundColor('#5f6368');
      }
    }

    // Presentado por: nombre, DNI, fecha y firma
    const presentado = cuerpo.appendParagraph('Presentado por');
    presentado.setHeading(DocumentApp.ParagraphHeading.HEADING3);
    presentado.setSpacingBefore(22);
    [
      ['Nombre y apellidos: ', firmante.nombre || '________________________________________'],
      ['DNI: ', firmante.dni || '____________________'],
      ['Fecha: ', d.fmt(ahora)],
    ].forEach(function (par) {
      const linea = cuerpo.appendParagraph(par[0] + par[1]);
      linea.editAsText().setBold(0, par[0].length - 1, true);
    });
    const etiquetaFirma = cuerpo.appendParagraph('Firma:');
    etiquetaFirma.setSpacingBefore(8);
    etiquetaFirma.editAsText().setBold(true);
    if (firmante.blob) {
      const img = cuerpo.appendImage(firmante.blob);
      const escala = Math.min(1, 200 / img.getWidth(), 80 / img.getHeight());
      img.setWidth(Math.round(img.getWidth() * escala)).setHeight(Math.round(img.getHeight() * escala));
    } else {
      const hueco = cuerpo.appendParagraph('\n\n________________________________');
      hueco.editAsText().setForegroundColor('#9aa0a6');
    }

    // Anexo: una página por ticket con su foto (sin enlaces externos)
    const anchoMax = cuerpo.getPageWidth() - 108;
    const altoMax = cuerpo.getPageHeight() - 96 - 90;
    d.tickets.forEach(function (t, i) {
      cuerpo.appendPageBreak();
      const cab = cuerpo.appendParagraph('Anexo · Ticket ' + (i + 1) + ' de ' + d.tickets.length);
      cab.setHeading(DocumentApp.ParagraphHeading.HEADING3);
      const info = cuerpo.appendParagraph([t.fecha ? d.fmt(t.fecha) : '', t.comercio, t.categoria, euros(t.importe)]
        .filter(Boolean).join('  ·  '));
      info.setSpacingAfter(10);
      info.editAsText().setFontSize(10).setForegroundColor('#3c4043');
      const foto = fotoDeTicket_(t.url);
      if (foto) {
        try {
          const img = cuerpo.appendImage(foto);
          const escala = Math.min(1, anchoMax / img.getWidth(), altoMax / img.getHeight());
          img.setWidth(Math.floor(img.getWidth() * escala)).setHeight(Math.floor(img.getHeight() * escala));
          return;
        } catch (e) {
          console.warn('No se pudo añadir la foto del ticket ' + (i + 1) + ': ' + e);
        }
      }
      const falta = cuerpo.appendParagraph('(No se ha encontrado la foto de este ticket)');
      falta.editAsText().setItalic(true).setForegroundColor('#80868b');
    });

    doc.saveAndClose();
    return DriveApp.getFileById(docId).getAs(MimeType.PDF).setName(titulo + '.pdf');
  } finally {
    borrarTemporal_(docId);
  }
}

/**
 * Devuelve la foto original de un ticket a partir del enlace a su PDF:
 * primero por la descripción del PDF ("Foto original: <url>") y, si no,
 * buscando en "Fotos originales" un archivo con el mismo nombre.
 */
function fotoDeTicket_(urlPdf) {
  const f = archivoFotoDeTicket_(urlPdf);
  return f ? f.getBlob() : null;
}

function archivoFotoDeTicket_(urlPdf) {
  const id = extraerIdArchivo_(urlPdf);
  if (!id) return null;
  try {
    const pdf = DriveApp.getFileById(id);
    const m = String(pdf.getDescription() || '').match(/Foto original:\s*(\S+)/);
    const idFoto = m ? extraerIdArchivo_(m[1]) : null;
    if (idFoto) {
      try {
        return DriveApp.getFileById(idFoto);
      } catch (e) { /* se busca por nombre */ }
    }
    const base = pdf.getName().replace(/\.pdf$/i, '');
    const padres = pdf.getParents();
    while (padres.hasNext()) {
      const fotos = padres.next().getFoldersByName(CONFIG.SUBCARPETA_FOTOS);
      while (fotos.hasNext()) {
        const carpeta = fotos.next();
        for (const ext of ['.jpg', '.png']) {
          const it = carpeta.getFilesByName(base + ext);
          if (it.hasNext()) return it.next();
        }
      }
    }
  } catch (e) {
    console.warn('Foto no encontrada para ' + urlPdf + ': ' + e);
  }
  return null;
}

function extraerIdArchivo_(url) {
  const m = String(url || '').match(/\/d\/([-\w]{10,})/) || String(url || '').match(/[?&]id=([-\w]{10,})/);
  return m ? m[1] : null;
}

/**
 * Envía por correo el informe PDF de un proyecto cerrado, como adjunto,
 * desde la cuenta de Gmail de quien usa la app.
 * @param {string} id proyecto
 * @param {{para:string, asunto:string, mensaje:string}} correo
 */
function enviarInforme(id, correo) {
  const p = obtenerProyecto_(id);
  if (!p.informeId) throw new Error('Este proyecto todavía no tiene informe. Ciérralo primero.');
  const para = String(correo.para || '').split(/[,;\s]+/).map(function (x) { return x.trim(); }).filter(Boolean);
  if (!para.length) throw new Error('Escribe el correo del destinatario.');
  const malos = para.filter(function (x) { return !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(x); });
  if (malos.length) throw new Error('Revisa este correo: ' + malos.join(', '));
  if (MailApp.getRemainingDailyQuota() < para.length) {
    throw new Error('Has llegado al límite diario de correos de Google. Prueba mañana o descarga el PDF y envíalo a mano.');
  }

  let pdf;
  try {
    pdf = DriveApp.getFileById(p.informeId);
  } catch (e) {
    throw new Error('No encuentro el PDF del informe. Reabre el proyecto y vuelve a cerrarlo.');
  }
  if (pdf.getSize() > 24 * 1024 * 1024) {
    throw new Error('El informe pesa demasiado para enviarlo por correo (más de 24 MB). Descárgalo y compártelo con un enlace.');
  }

  const firmante = leerFirmante_();
  MailApp.sendEmail({
    to: para.join(','),
    subject: String(correo.asunto || ('Informe de gastos - ' + p.nombre)).slice(0, 200),
    body: String(correo.mensaje || ''),
    name: firmante.nombre || 'Tickets de gastos',
    attachments: [pdf.getBlob()],
  });
  props_().setProperty('ULTIMO_DESTINATARIO', para.join(', '));
  p.enviado = new Date().toISOString();
  p.enviadoA = para.join(', ');
  guardarProyecto_(p);
  return { para: para.join(', '), lista: listarProyectos() };
}

function estilarTabla_(tabla, anchos, columnasDerecha) {
  tabla.setBorderColor('#c5cae9');
  anchos.forEach(function (a, i) { tabla.setColumnWidth(i, a); });
  for (let f = 0; f < tabla.getNumRows(); f++) {
    const fila = tabla.getRow(f);
    for (let c = 0; c < fila.getNumCells(); c++) {
      const celda = fila.getCell(c);
      celda.setPaddingTop(4);
      celda.setPaddingBottom(4);
      celda.editAsText().setFontSize(10);
      if (columnasDerecha.indexOf(c) !== -1) {
        celda.getChild(0).asParagraph().setAlignment(DocumentApp.HorizontalAlignment.RIGHT);
      }
      if (f === 0) celda.setBackgroundColor('#e8eaf6');
    }
  }
  tabla.getRow(0).editAsText().setBold(true);
}

/* ------------------------------------------------------------------ */
/* Firmante: nombre, DNI y firma para los informes                     */
/* ------------------------------------------------------------------ */

const NOMBRE_ARCHIVO_FIRMA = 'Firma para informes (no borrar).png';

function leerFirmante_() {
  const p = props_();
  let blob = null;
  const id = p.getProperty('FIRMA_ID');
  if (id) {
    try {
      const f = DriveApp.getFileById(id);
      if (!f.isTrashed()) blob = f.getBlob();
    } catch (e) { /* firma borrada */ }
  }
  return {
    nombre: p.getProperty('FIRMANTE_NOMBRE') || '',
    dni: p.getProperty('FIRMANTE_DNI') || '',
    blob: blob,
  };
}

/** Para la app. Con conImagen, incluye la firma como data URL para verla. */
function firmanteParaPantalla_(conImagen) {
  const f = conImagen ? leerFirmante_() : null;
  const p = props_();
  return {
    nombre: p.getProperty('FIRMANTE_NOMBRE') || '',
    dni: p.getProperty('FIRMANTE_DNI') || '',
    tieneFirma: conImagen ? !!f.blob : !!p.getProperty('FIRMA_ID'),
    firma: conImagen && f.blob
      ? 'data:' + f.blob.getContentType() + ';base64,' + Utilities.base64Encode(f.blob.getBytes())
      : null,
  };
}

/**
 * @param {{nombre:string, dni:string, firmaBase64:(string|undefined), borrarFirma:boolean}} f
 *   firmaBase64: PNG nuevo (sin el prefijo data:). Si no viene, se conserva la firma actual.
 */
function guardarFirmante_(f) {
  const p = props_();
  const nombre = String(f.nombre || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  let dni = String(f.dni || '').trim();
  if (dni) {
    const valido = dniValido_(dni);
    if (!valido) throw new Error('El DNI/NIE no es válido. Revisa los números y la letra (ej.: 12345678Z).');
    dni = valido;
  }
  p.setProperty('FIRMANTE_NOMBRE', nombre);
  p.setProperty('FIRMANTE_DNI', dni);

  const anterior = p.getProperty('FIRMA_ID');
  const quitarAnterior = function () {
    if (!anterior) return;
    try { DriveApp.getFileById(anterior).setTrashed(true); } catch (e) { /* ya no existe */ }
    p.deleteProperty('FIRMA_ID');
  };
  if (f.firmaBase64) {
    const bytes = Utilities.base64Decode(f.firmaBase64);
    if (bytes.length > 1024 * 1024) throw new Error('La imagen de la firma es demasiado grande.');
    const archivo = obtenerCarpetaRaiz_().createFile(
      Utilities.newBlob(bytes, 'image/png', NOMBRE_ARCHIVO_FIRMA));
    archivo.setDescription('Firma que se añade a los informes de cierre de proyecto.');
    quitarAnterior();
    p.setProperty('FIRMA_ID', archivo.getId());
  } else if (f.borrarFirma) {
    quitarAnterior();
  }
}

/** Devuelve el DNI/NIE normalizado (12345678Z) si la letra es correcta, o null. */
function dniValido_(s) {
  const t = String(s || '').toUpperCase().replace(/[\s.\-]/g, '');
  const letras = 'TRWAGMYFPDXBNJZSQVHLCKE';
  let m = t.match(/^(\d{8})([A-Z])$/);
  if (m) return letras[Number(m[1]) % 23] === m[2] ? t : null;
  m = t.match(/^([XYZ])(\d{7})([A-Z])$/);
  if (m) {
    const num = Number('XYZ'.indexOf(m[1]) + m[2]);
    return letras[num % 23] === m[3] ? t : null;
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* Ajustes                                                             */
/* ------------------------------------------------------------------ */

function obtenerConfiguracion() {
  const carpeta = obtenerCarpetaRaiz_();
  const libro = obtenerHoja_().getParent();
  return {
    carpeta: { id: carpeta.getId(), nombre: carpeta.getName(), ruta: rutaCarpeta_(carpeta) },
    nombreHoja: libro.getName(),
    hojaUrl: libro.getUrl(),
    categorias: obtenerCategorias_(),
    precioKm: precioKm_(),
    firmante: firmanteParaPantalla_(true),
  };
}

/**
 * Lista las subcarpetas de una carpeta de Drive (para el selector).
 * @param {string=} idOEnlace ID o enlace de la carpeta; vacío = Mi unidad.
 */
function listarCarpetas(idOEnlace) {
  let carpeta;
  if (!idOEnlace) {
    carpeta = DriveApp.getRootFolder();
  } else {
    try {
      carpeta = DriveApp.getFolderById(extraerIdDrive_(idOEnlace));
      carpeta.getName();
    } catch (e) {
      throw new Error('No encuentro esa carpeta. Revisa el enlace o que tengas acceso.');
    }
  }
  const subcarpetas = [];
  const it = carpeta.getFolders();
  while (it.hasNext() && subcarpetas.length < 300) {
    const f = it.next();
    if (!f.isTrashed()) subcarpetas.push({ id: f.getId(), nombre: f.getName() });
  }
  subcarpetas.sort(function (a, b) { return a.nombre.localeCompare(b.nombre, 'es'); });
  const ruta = rutaCarpeta_(carpeta);
  return {
    id: carpeta.getId(),
    nombre: ruta[ruta.length - 1].nombre,
    ruta: ruta,
    subcarpetas: subcarpetas,
  };
}

function crearCarpeta(idPadre, nombre) {
  nombre = String(nombre || '').trim();
  if (!nombre) throw new Error('Escribe un nombre para la carpeta.');
  const padre = idPadre ? DriveApp.getFolderById(idPadre) : DriveApp.getRootFolder();
  return listarCarpetas(padre.createFolder(nombre).getId());
}

/**
 * Guarda los ajustes.
 * @param {{carpetaId:string, categorias:string[], firmante:Object}} cfg
 *   Si cambia la carpeta, el registro general se mueve con ella.
 */
function guardarConfiguracion(cfg) {
  const p = props_();
  if (cfg.firmante) guardarFirmante_(cfg.firmante);

  const vistas = {};
  const categorias = (cfg.categorias || []).map(function (c) { return String(c).trim(); })
    .filter(function (c) {
      const k = c.toLowerCase();
      if (!c || vistas[k]) return false;
      vistas[k] = true;
      return true;
    });
  if (!categorias.length) throw new Error('Añade al menos una categoría.');

  let carpeta;
  try {
    carpeta = DriveApp.getFolderById(extraerIdDrive_(cfg.carpetaId));
    carpeta.getName();
  } catch (e) {
    throw new Error('No encuentro la carpeta elegida.');
  }

  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    p.setProperty('CARPETA_ID', carpeta.getId());
    p.setProperty('CATEGORIAS', JSON.stringify(categorias));
    if (cfg.precioKm != null && String(cfg.precioKm).trim() !== '') {
      const precio = aNumero_(String(cfg.precioKm));
      if (precio == null || precio < 0 || precio > 5) throw new Error('El precio por km no es válido (ej.: 0,26).');
      p.setProperty('PRECIO_KM', String(precio));
    }

    // El registro general acompaña siempre a la carpeta principal.
    const hoja = obtenerHoja_();
    const registro = DriveApp.getFileById(hoja.getParent().getId());
    if (!estaEnCarpeta_(registro, carpeta)) registro.moveTo(carpeta);
    aplicarValidacionCategorias_(hoja);
  } finally {
    lock.releaseLock();
  }
  return obtenerConfiguracion();
}

/* ------------------------------------------------------------------ */
/* Drive y hoja de cálculo                                            */
/* ------------------------------------------------------------------ */

/**
 * Borra definitivamente un documento temporal (los que se usan para leer el
 * ticket o generar un PDF), para que no se acumulen en la papelera.
 */
function borrarTemporal_(id) {
  try {
    Drive.Files.remove(id);
  } catch (e) {
    try { DriveApp.getFileById(id).setTrashed(true); } catch (x) { /* ya no existe */ }
  }
}

function props_() {
  return PropertiesService.getScriptProperties();
}

function obtenerCategorias_() {
  try {
    const c = JSON.parse(props_().getProperty('CATEGORIAS'));
    if (Array.isArray(c) && c.length) return c;
  } catch (e) { /* por defecto */ }
  return CONFIG.CATEGORIAS.slice();
}

function obtenerCarpetaRaiz_() {
  const p = props_();
  const id = p.getProperty('CARPETA_ID');
  if (id) {
    try {
      const carpeta = DriveApp.getFolderById(id);
      if (!carpeta.isTrashed()) return carpeta;
    } catch (e) { /* se volverá a crear */ }
  }
  const existentes = DriveApp.getFoldersByName(CONFIG.NOMBRE_CARPETA);
  const carpeta = existentes.hasNext() ? existentes.next() : DriveApp.createFolder(CONFIG.NOMBRE_CARPETA);
  p.setProperty('CARPETA_ID', carpeta.getId());
  return carpeta;
}

function obtenerSubcarpeta_(padre, nombre) {
  const existentes = padre.getFoldersByName(nombre);
  return existentes.hasNext() ? existentes.next() : padre.createFolder(nombre);
}

function estaEnCarpeta_(archivo, carpeta) {
  const padres = archivo.getParents();
  while (padres.hasNext()) {
    if (padres.next().getId() === carpeta.getId()) return true;
  }
  return false;
}

let idRaiz_ = null;
function rutaCarpeta_(carpeta) {
  if (!idRaiz_) idRaiz_ = DriveApp.getRootFolder().getId();
  const ruta = [];
  let actual = carpeta;
  for (let i = 0; i < 25 && actual; i++) {
    const esRaiz = actual.getId() === idRaiz_;
    ruta.unshift({ id: actual.getId(), nombre: esRaiz ? 'Mi unidad' : actual.getName() });
    if (esRaiz) break;
    const padres = actual.getParents();
    actual = padres.hasNext() ? padres.next() : null;
  }
  return ruta;
}

function extraerIdDrive_(s) {
  s = String(s || '').trim();
  const m = s.match(/folders\/([-\w]{10,})/) || s.match(/[?&]id=([-\w]{10,})/);
  return m ? m[1] : s;
}

function buscarLibroEnCarpeta_(carpeta, nombre) {
  const it = carpeta.getFilesByName(nombre);
  while (it.hasNext()) {
    const f = it.next();
    if (f.getMimeType() === MimeType.GOOGLE_SHEETS && !f.isTrashed()) {
      return SpreadsheetApp.openById(f.getId());
    }
  }
  return null;
}

function crearLibro_(carpeta, nombre) {
  const ss = SpreadsheetApp.create(nombre);
  DriveApp.getFileById(ss.getId()).moveTo(carpeta);
  return ss;
}

function obtenerLibro_() {
  const p = props_();
  const id = p.getProperty('HOJA_ID');
  if (id) {
    try {
      const archivo = DriveApp.getFileById(id);
      if (!archivo.isTrashed()) {
        marcarComoRegistro_(archivo);
        return SpreadsheetApp.openById(id);
      }
    } catch (e) { /* se buscará o creará */ }
  }
  const carpeta = obtenerCarpetaRaiz_();
  const ss = buscarLibroEnCarpeta_(carpeta, CONFIG.NOMBRE_HOJA) ||
    buscarLibroEnCarpeta_(carpeta, CONFIG.NOMBRE_HOJA_ANTIGUO) ||
    crearLibro_(carpeta, CONFIG.NOMBRE_HOJA);
  p.setProperty('HOJA_ID', ss.getId());
  marcarComoRegistro_(DriveApp.getFileById(ss.getId()));
  return ss;
}

/** La hoja general pasa a ser un registro automático: nombre fijo y descripción. */
function marcarComoRegistro_(archivo) {
  const p = props_();
  if (p.getProperty('REGISTRO_MARCADO') === archivo.getId()) return;
  if (archivo.getName() !== CONFIG.NOMBRE_HOJA) archivo.setName(CONFIG.NOMBRE_HOJA);
  archivo.setDescription('Registro automático de todos los tickets de todos los proyectos. ' +
    'Lo usa la app para los Totales y como copia de seguridad. No hace falta tocarlo.');
  p.setProperty('REGISTRO_MARCADO', archivo.getId());
}

/** Devuelve la pestaña "Gastos" (la crea o actualiza si hace falta). */
function obtenerHoja_() {
  const ss = obtenerLibro_();
  let hoja = ss.getSheetByName(CONFIG.NOMBRE_PESTANA);
  if (!hoja) {
    const primera = ss.getSheets()[0];
    if (primera.getLastRow() === 0 && primera.getName() !== CONFIG.NOMBRE_RESUMEN) {
      hoja = primera.setName(CONFIG.NOMBRE_PESTANA);
    } else {
      hoja = ss.insertSheet(CONFIG.NOMBRE_PESTANA, 0);
    }
    formatearHojaGastos_(hoja);
  } else if (hoja.getLastColumn() === 4 &&
      String(hoja.getRange(1, 3).getValue()) === 'Comercio' &&
      String(hoja.getRange(1, 4).getValue()) === 'Importe') {
    // Hoja de la versión anterior (sin Categoría ni Proyecto): se añaden las columnas.
    hoja.insertColumnsAfter(COL.COMERCIO, 2);
    formatearHojaGastos_(hoja);
  }
  if (!ss.getSheetByName(CONFIG.NOMBRE_RESUMEN)) crearHojaResumen_(ss);
  const cabEstado = hoja.getRange(1, COL.ESTADO);
  if (!cabEstado.getValue()) cabEstado.setValue('Estado').setFontWeight('bold').setBackground('#e8f0fe');
  return hoja;
}

function formatearHojaGastos_(hoja) {
  hoja.getRange(1, 1, 1, NCOLS)
    .setValues([CABECERAS])
    .setFontWeight('bold')
    .setBackground('#e8f0fe');
  hoja.setFrozenRows(1);
  hoja.getRange('A2:A').setNumberFormat('dd/mm/yyyy');
  hoja.getRange('B2:B').setNumberFormat('@');
  hoja.getRange('C2:E').setNumberFormat('@');
  hoja.getRange('F2:F').setNumberFormat('#,##0.00 [$€-C0A]');
  [100, 70, 240, 150, 160, 100].forEach(function (ancho, i) { hoja.setColumnWidth(i + 1, ancho); });
  aplicarValidacionCategorias_(hoja);
}

function aplicarValidacionCategorias_(hoja) {
  const regla = SpreadsheetApp.newDataValidation()
    .requireValueInList(obtenerCategorias_(), true)
    .setAllowInvalid(true)
    .build();
  hoja.getRange(2, COL.CATEGORIA, Math.max(1, hoja.getMaxRows() - 1), 1).setDataValidation(regla);
}

/**
 * Pestaña "Resumen": eliges Desde / Hasta / Proyecto y muestra el total,
 * el número de tickets y el desglose por categoría y por proyecto.
 */
function crearHojaResumen_(ss) {
  const r = ss.insertSheet(CONFIG.NOMBRE_RESUMEN);
  const g = "'" + CONFIG.NOMBRE_PESTANA + "'!";
  const hoy = new Date();

  r.getRange('A1').setValue('Resumen de gastos').setFontSize(14).setFontWeight('bold');
  r.getRange('A3:A5').setValues([['Desde'], ['Hasta'], ['Proyecto']]).setFontWeight('bold');
  r.getRange('B3:B4').setValues([[new Date(hoy.getFullYear(), hoy.getMonth(), 1)],
    [new Date(hoy.getFullYear(), hoy.getMonth(), hoy.getDate())]]).setNumberFormat('dd/mm/yyyy');
  r.getRange('B3:B5').setBackground('#fef7e0');
  r.getRange('C3').setValue('← cambia las fechas');
  r.getRange('C5').setValue('← vacío = todos los proyectos');
  r.getRange('C3:C5').setFontColor('#80868b');
  r.getRange('B5').setDataValidation(SpreadsheetApp.newDataValidation()
    .requireValueInRange(ss.getSheetByName(CONFIG.NOMBRE_PESTANA).getRange('E2:E'), true)
    .setAllowInvalid(true).build());

  const fechas = g + 'A2:A, ">="&B3, ' + g + 'A2:A, "<="&B4';
  const deProyecto = ', ' + g + 'E2:E, B5';
  const formulas = {
    B7: '=IF(B5="", SUMIFS(' + g + 'F2:F, ' + fechas + '), SUMIFS(' + g + 'F2:F, ' + fechas + deProyecto + '))',
    B8: '=IF(B5="", COUNTIFS(' + fechas + ', ' + g + 'F2:F, "<>"), COUNTIFS(' + fechas + ', ' + g + 'F2:F, "<>"' + deProyecto + '))',
  };
  r.getRange('A7:A8').setValues([['Total'], ['Nº de tickets']]).setFontWeight('bold');
  r.getRange('B7').setNumberFormat('#,##0.00 [$€-C0A]').setFontWeight('bold').setFontSize(12);
  r.getRange('B8').setNumberFormat('0');

  const isoFecha = function (celda) {
    return 'TEXT(YEAR(' + celda + '),"0000")&"-"&TEXT(MONTH(' + celda + '),"00")&"-"&TEXT(DAY(' + celda + '),"00")';
  };
  const donde = '" where A >= date \'"&' + isoFecha('B3') + '&"\' and A <= date \'"&' + isoFecha('B4') +
    '&"\' and F is not null"&IF(B5="", "", " and E = \'"&B5&"\'")';
  const consulta = function (col, titulo) {
    return '=IFERROR(QUERY(' + g + 'A2:F, "select ' + col + ', sum(F)"&' + donde +
      '&" group by ' + col + ' order by sum(F) desc label ' + col + ' \'' + titulo +
      '\', sum(F) \'Total\'", 0), "Sin gastos en el periodo")';
  };
  formulas.A11 = consulta('D', 'Categoría');
  formulas.D11 = consulta('E', 'Proyecto');
  r.getRange('A10').setValue('Por categoría').setFontWeight('bold');
  r.getRange('D10').setValue('Por proyecto').setFontWeight('bold');
  ponerFormulas_(r, formulas);
  r.getRange('B12:B200').setNumberFormat('#,##0.00 [$€-C0A]');
  r.getRange('E12:E200').setNumberFormat('#,##0.00 [$€-C0A]');
  r.setColumnWidth(1, 160);
  r.setColumnWidth(2, 120);
  r.setColumnWidth(3, 40);
  r.setColumnWidth(4, 160);
  r.setColumnWidth(5, 120);
}

/**
 * Escribe las fórmulas. Si alguna da error de análisis (hojas configuradas
 * para usar ";" como separador), se vuelve a escribir con ";".
 */
function ponerFormulas_(hoja, formulas) {
  Object.keys(formulas).forEach(function (celda) {
    hoja.getRange(celda).setFormula(formulas[celda]);
  });
  SpreadsheetApp.flush();
  Object.keys(formulas).forEach(function (celda) {
    const rango = hoja.getRange(celda);
    if (/^#ERROR/.test(rango.getDisplayValue())) {
      rango.setFormula(aPuntoYComa_(formulas[celda]));
    }
  });
}

/** Cambia las comas separadoras de argumentos por ";" (sin tocar los textos). */
function aPuntoYComa_(formula) {
  let salida = '';
  let enTexto = false;
  for (let i = 0; i < formula.length; i++) {
    const c = formula[i];
    if (c === '"') enTexto = !enTexto;
    salida += (c === ',' && !enTexto) ? ';' : c;
  }
  return salida;
}

/** Si la pestaña Resumen muestra errores (versión anterior), se rehace. */
function revisarResumen_(ss) {
  const r = ss.getSheetByName(CONFIG.NOMBRE_RESUMEN);
  if (!r) return;
  const valores = ['B7', 'B8', 'A11', 'D11'].map(function (c) { return r.getRange(c).getDisplayValue(); });
  if (valores.some(function (v) { return /^#ERROR/.test(v); })) {
    const pos = r.getIndex();
    ss.deleteSheet(r);
    crearHojaResumen_(ss);
    ss.setActiveSheet(ss.getSheetByName(CONFIG.NOMBRE_RESUMEN));
    ss.moveActiveSheet(pos);
  }
}

/** Crea un PDF con la foto del ticket y sus datos en la cabecera. */
function crearPdf_(imagen, titulo, lineasInfo) {
  const doc = DocumentApp.create(titulo);
  const docId = doc.getId();
  try {
    const cuerpo = doc.getBody();
    const margen = 36;
    cuerpo.setMarginTop(margen).setMarginBottom(margen)
      .setMarginLeft(margen).setMarginRight(margen);

    const cabecera = cuerpo.getParagraphs()[0];
    cabecera.setText(titulo);
    cabecera.setHeading(DocumentApp.ParagraphHeading.HEADING3);
    lineasInfo.forEach(function (linea) {
      cuerpo.appendParagraph(linea).editAsText().setFontSize(10);
    });

    const img = cuerpo.appendImage(imagen);
    const ancho = img.getWidth();
    const alto = img.getHeight();
    const anchoMax = cuerpo.getPageWidth() - 2 * margen;
    const altoMax = cuerpo.getPageHeight() - 2 * margen - 130; // espacio para la cabecera
    const escala = Math.min(1, anchoMax / ancho, altoMax / alto);
    img.setWidth(Math.floor(ancho * escala)).setHeight(Math.floor(alto * escala));

    doc.saveAndClose();
    return DriveApp.getFileById(docId).getAs(MimeType.PDF).setName(titulo + '.pdf');
  } finally {
    borrarTemporal_(docId);
  }
}

/* ------------------------------------------------------------------ */
/* Recordar la categoría de cada comercio                              */
/* ------------------------------------------------------------------ */

function leerRecordados_() {
  try {
    const lista = JSON.parse(props_().getProperty('CATEGORIA_POR_COMERCIO') || '[]');
    const mapa = {};
    lista.forEach(function (par) { mapa[par[0]] = par[1]; });
    return mapa;
  } catch (e) {
    return {};
  }
}

function recordarCategoria_(comercio, categoria) {
  const clave = normalizar_(comercio);
  if (!clave) return;
  let lista;
  try { lista = JSON.parse(props_().getProperty('CATEGORIA_POR_COMERCIO') || '[]'); } catch (e) { lista = []; }
  lista = lista.filter(function (par) { return par[0] !== clave; });
  lista.push([clave, categoria]);
  if (lista.length > MAX_RECORDADOS) lista = lista.slice(-MAX_RECORDADOS);
  props_().setProperty('CATEGORIA_POR_COMERCIO', JSON.stringify(lista));
}

function fechaDesdeIso_(s) {
  const m = String(s || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null;
}

function redondear_(n) {
  return Math.round(n * 100) / 100;
}

/* ------------------------------------------------------------------ */
/* Lectura del texto del ticket (funciones puras, sin servicios)       */
/* ------------------------------------------------------------------ */

/**
 * Extrae fecha (AAAA-MM-DD), hora (HH:MM), comercio e importe del texto OCR.
 * Devuelve null en cada campo que no encuentre.
 */
function parsearTextoTicket_(texto) {
  const res = { fecha: null, hora: null, comercio: null, importe: null };
  if (!texto) return res;
  const lineas = String(texto).split(/\r?\n/).map(function (l) { return l.trim(); }).filter(Boolean);

  // Fecha: 19/11/2026, 19-11-26, 19.11.2026 o 2026-11-19
  let m;
  const reFecha = /\b(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{4}|\d{2})\b/g;
  while (!res.fecha && (m = reFecha.exec(texto))) {
    let anio = Number(m[3]);
    if (anio < 100) anio += 2000;
    res.fecha = fechaValida_(anio, Number(m[2]), Number(m[1]));
  }
  const reFechaIso = /\b(\d{4})[\/\-.](\d{1,2})[\/\-.](\d{1,2})\b/g;
  while (!res.fecha && (m = reFechaIso.exec(texto))) {
    res.fecha = fechaValida_(Number(m[1]), Number(m[2]), Number(m[3]));
  }

  // Hora: 14:35 o 14:35:12
  m = texto.match(/\b([01]?\d|2[0-3]):([0-5]\d)(?::[0-5]\d)?\b/);
  if (m) res.hora = pad2_(Number(m[1])) + ':' + m[2];

  // Importe
  res.importe = buscarImporte_(lineas);

  // Comercio: primera línea "con nombre" de la cabecera del ticket
  const excluir = /factura|ticket|simplificad|c\.?i\.?f|n\.?i\.?f|\btel|telf|tfno|www|http|@|fecha|hora|\bc\/|calle|avda|avenida|plaza|^\d|bienvenid|gracias|caja|cajer/i;
  for (let i = 0; i < Math.min(lineas.length, 8); i++) {
    const linea = lineas[i];
    const letras = (linea.match(/[a-záéíóúüñ]/gi) || []).length;
    if (letras >= 3 && !excluir.test(linea)) {
      res.comercio = formatearNombre_(linea);
      break;
    }
  }
  return res;
}

function buscarImporte_(lineas) {
  const reNum = /(?:^|[^\d])(\d{1,3}(?:[.\s]\d{3})+[.,]\d{2}|\d+[.,]\d{2})(?!\d)/g;
  const numerosEn = function (linea) {
    const nums = [];
    let m;
    reNum.lastIndex = 0;
    while ((m = reNum.exec(linea))) {
      const n = aNumero_(m[1]);
      if (n != null && n > 0 && n < 100000) nums.push(n);
    }
    return nums;
  };
  const candidatosEn = function (filtro, exclusion) {
    const c = [];
    lineas.forEach(function (linea, i) {
      if (filtro.test(linea) && !(exclusion && exclusion.test(linea))) {
        let nums = numerosEn(linea);
        if (!nums.length && i + 1 < lineas.length) nums = numerosEn(lineas[i + 1]);
        Array.prototype.push.apply(c, nums);
      }
    });
    return c;
  };

  // 1) Líneas con "TOTAL" (no subtotal, base imponible, cuotas, descuentos...)
  let c = candidatosEn(/total/i, /sub\s*-?\s*total|base|cuota|descuento|ahorro|art[ií]culos|unidades|\buds\b|puntos/i);
  if (c.length) return Math.max.apply(null, c);

  // 2) Otras palabras típicas del importe pagado
  c = candidatosEn(/importe|a pagar|pagado|tarjeta|visa|mastercard|efectivo|\beur\b|€/i, /cambio|devol/i);
  if (c.length) return Math.max.apply(null, c);

  // 3) El mayor importe del ticket
  c = [];
  lineas.forEach(function (l) { Array.prototype.push.apply(c, numerosEn(l)); });
  return c.length ? Math.max.apply(null, c) : null;
}

/** "1.234,56" / "1,234.56" / "12,50" / "12.50" -> número */
function aNumero_(s) {
  if (s == null) return null;
  s = String(s).replace(/[\s€]/g, '');
  if (!s) return null;
  const sep = Math.max(s.lastIndexOf(','), s.lastIndexOf('.'));
  let n;
  if (sep === -1) {
    n = Number(s);
  } else {
    const decimales = s.slice(sep + 1);
    const entero = s.slice(0, sep).replace(/[.,]/g, '');
    // "1.234" sin decimales reales: separador de miles
    n = decimales.length === 3 && sep > 0 ? Number(entero + decimales) : Number(entero + '.' + decimales);
  }
  return isNaN(n) ? null : Math.round(n * 100) / 100;
}

function fechaValida_(anio, mes, dia) {
  if (mes < 1 || mes > 12 || dia < 1 || dia > 31 || anio < 2000 || anio > 2100) return null;
  const d = new Date(anio, mes - 1, dia);
  if (d.getMonth() !== mes - 1) return null;
  return anio + '-' + pad2_(mes) + '-' + pad2_(dia);
}

/** "MERCADONA, S.A." -> "Mercadona, S.A." (solo si viene todo en mayúsculas) */
function formatearNombre_(linea) {
  let s = linea.replace(/\s+/g, ' ').trim().slice(0, 60);
  if (s === s.toUpperCase()) {
    s = s.toLowerCase().replace(/(^|[\s\-'(])([a-záéíóúüñ])/g, function (_, a, b) { return a + b.toUpperCase(); })
      .replace(/\b(S\.?l\.?u?|S\.?a\.?)(?=$|[\s.,])/gi, function (x) { return x.toUpperCase(); });
  }
  return s;
}

function limpiarNombre_(s) {
  return s.replace(/[\\\/:*?"<>|#%]/g, '').replace(/\s+/g, ' ').trim().slice(0, 50) || 'Comercio';
}

function pad2_(n) {
  return (n < 10 ? '0' : '') + n;
}

/** "Mercadona, S.A." -> "mercadona s a" (para recordar la categoría) */
function normalizar_(s) {
  return String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9ñ]+/g, ' ').trim();
}

// Permite probar el parser con Node (no afecta a Apps Script).
if (typeof module !== 'undefined') {
  module.exports = { parsearTextoTicket_, aNumero_, formatearNombre_, normalizar_, obtenerTotales, dniValido_, calcularHoras_, horasTexto_, horarioTexto_ };
}
