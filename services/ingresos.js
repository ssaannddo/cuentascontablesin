const { query, execute } = require('../db/firebird');

function formatearCuentaContable(cuenta, maxLength = 20) {
  if (!cuenta) return null;

  const sinGuiones = String(cuenta).replace(/-/g, '').trim();

  if (!sinGuiones) return null;
  if (!/^\d+$/.test(sinGuiones)) return null;

  const length = Number(maxLength) || 20;
  if (length <= 0) return null;

  // La cuenta en COI debe ser numérica y terminar en '4'.
  // Se ajusta al máximo permitido por el campo de la tabla (p.ej. CHAR(20)).
  const base = sinGuiones.padEnd(length, '0');
  if (length === 1) return '4';
  return base.slice(0, length - 1) + '4';
}

function detectarEmpresaDesdeRuta(databasePath) {
  const valor = String(databasePath || '').trim();
  const match = valor.match(/EMPRE0*(\d{1,2})(?:\D|$)/i);

  if (!match) return null;

  return String(Number(match[1])).padStart(2, '0');
}

function normalizarEmpresaSae(empresa, databasePath) {
  const detectada = detectarEmpresaDesdeRuta(databasePath);
  const valor = String(empresa ?? '').trim();

  if (detectada) return detectada;
  if (!valor) return '03';

  if (!/^\d{1,2}$/.test(valor)) {
    throw new Error('La empresa SAE debe ser numerica de 1 o 2 digitos. Ejemplo: 3 o 03');
  }

  return valor.padStart(2, '0');
}

function obtenerTablasSae(configSae) {
  const empresa = normalizarEmpresaSae(
    configSae && configSae.empresa,
    configSae && configSae.database
  );

  return {
    empresa,
    tablaFacturas: `FACTF${empresa}`,
    tablaClientes: `CLIE${empresa}`
  };
}

async function obtenerLongitudCampo(config, tabla, campo) {
  try {
    const sql = `
      SELECT f.RDB$FIELD_LENGTH AS LENGTH
      FROM RDB$RELATION_FIELDS rf
      JOIN RDB$FIELDS f ON rf.RDB$FIELD_SOURCE = f.RDB$FIELD_NAME
      WHERE rf.RDB$RELATION_NAME = ?
        AND rf.RDB$FIELD_NAME = ?
    `;

    const rows = await query(config, sql, [String(tabla).toUpperCase(), String(campo).toUpperCase()]);
    if (!rows || !rows.length) return null;

    const raw = rows[0].LENGTH ?? rows[0]['RDB$FIELD_LENGTH'];
    const length = Number(raw);
    return Number.isFinite(length) ? length : null;
  } catch {
    return null;
  }
}

function obtenerNombreTablaAuxiliar(anioCorto) {
  let valor = String(anioCorto).trim();

  // Soportar años en formato corto (24) o completo (2024).
  if (/^\d{4}$/.test(valor)) {
    valor = valor.slice(-2);
  }

  if (!/^\d{2}$/.test(valor)) {
    throw new Error('El año corto debe tener 2 dígitos. Ejemplo: 25');
  }

  return `AUXILIAR${valor}`;
}

function limpiarFolio(folio) {
  return String(folio || '')
    .replace(/\s+/g, '')
    .replace(/,+$/, '')
    .trim()
    .toUpperCase();
}

function normalizarClaveCliente(clave) {
  return String(clave || '').trim();
}

function limitarTexto(valor, maxLength) {
  if (!valor || !maxLength || maxLength <= 0) return String(valor || '');
  const s = String(valor);
  return s.length > maxLength ? s.slice(0, maxLength) : s;
}

function chunkArray(arr, size) {
  const chunks = [];
  for (let i = 0; i < arr.length; i += size) {
    chunks.push(arr.slice(i, i + size));
  }
  return chunks;
}

function extraerFolioFactura(concepto) {
  if (!concepto) return null;

  // Estrategia: buscar lo que está entre "F-" y "/"
  // Ej: "OTR-F-A 11062 COBRO ... F-A11062/SECRETARIA..."
  //     "OTR-F-10874 COBRO ... F-A10874/SECRETARIA..."
  // Queremos: "A11062" o "A10874" (sin espacios)
  
  const match = String(concepto).match(/F-\s*([^\s/]+)\s*(?:\S*?\s)*\//);
  if (match) {
    return match[1].replace(/\s+/g, '').trim();
  }

  // Fallback: si no hay "/", busca cualquier cosa después de "F-"
  const fallback = String(concepto).match(/F-\s*([A-Za-z0-9]+)/i);
  return fallback ? fallback[1] : null;
}

async function obtenerMovimientosIngreso(configCoi, anioTabla) {
  const tablaAux = obtenerNombreTablaAuxiliar(anioTabla);

  const sql = `
    SELECT
      TIPO_POLI,
      NUM_POLIZ,
      PERIODO,
      EJERCICIO,
      FECHA_POL,
      NUM_PART,
      NUM_CTA,
      DEBE_HABER,
      CONCEP_PO
    FROM ${tablaAux}
    WHERE TIPO_POLI = 'Ig'
      AND DEBE_HABER = 'H'
      AND NUM_CTA STARTING WITH '105'
      AND CONCEP_PO CONTAINING 'F-'
    ORDER BY EJERCICIO, PERIODO, NUM_POLIZ, NUM_PART
  `;

  const rows = await query(configCoi, sql);

  return rows.map(r => ({
    ...r,
    FOLIO_FACTURA: extraerFolioFactura(r.CONCEP_PO)
  }));
}

async function buscarFacturasSaeEnBloque(configSae, tablaFacturas, folios) {
  if (!folios.length) return new Map();

  const mapa = new Map();
  const maxLenCveDoc = (await obtenerLongitudCampo(configSae, tablaFacturas, 'CVE_DOC')) || 0;
  console.log(`SAE: ${tablaFacturas}.CVE_DOC max length = ${maxLenCveDoc}`);
  const foliosAjustados = folios.map(f => limitarTexto(f, maxLenCveDoc));
  const maxFolioLen = Math.max(0, ...foliosAjustados.map(f => String(f).length));
  console.log(`SAE: max folio length (post-trunc) = ${maxFolioLen}`);
  const chunks = chunkArray(foliosAjustados, 300);

  for (const chunk of chunks) {
    const placeholders = chunk.map(() => '?').join(', ');

    const sql = `
      SELECT
        TRIM(${tablaFacturas}.TIP_DOC) AS TIP_DOC,
        TRIM(${tablaFacturas}.CVE_DOC) AS CVE_DOC,
        TRIM(${tablaFacturas}.CVE_CLPV) AS CVE_CLPV,
        ${tablaFacturas}.STATUS,
        ${tablaFacturas}.FECHA_DOC,
        ${tablaFacturas}.CTLPOL,
        ${tablaFacturas}.UUID
      FROM ${tablaFacturas}
      WHERE UPPER(TRIM(${tablaFacturas}.CVE_DOC)) IN (${placeholders})
    `;

    let rows;
    try {
      rows = await query(configSae, sql, chunk);
    } catch (error) {
      throw new Error(
        `Error en buscarFacturasSaeEnBloque (${tablaFacturas}.CVE_DOC max ${maxLenCveDoc}): ${error.message || error}`
      );
    }

    for (const row of rows) {
      const key = limpiarFolio(row.CVE_DOC);
      if (!mapa.has(key)) {
        mapa.set(key, row);
      }
    }
  }

  return mapa;
}

async function buscarClientesSaeEnBloque(configSae, tablaClientes, clavesCliente) {
  if (!clavesCliente.length) return new Map();

  const mapa = new Map();
  const maxLenClave = (await obtenerLongitudCampo(configSae, tablaClientes, 'CLAVE')) || 0;
  console.log(`SAE: ${tablaClientes}.CLAVE max length = ${maxLenClave}`);
  const clavesAjustadas = clavesCliente.map(c => limitarTexto(c, maxLenClave));
  const maxClaveLen = Math.max(0, ...clavesAjustadas.map(c => String(c).length));
  console.log(`SAE: max clave length (post-trunc) = ${maxClaveLen}`);
  const chunks = chunkArray(clavesAjustadas, 300);

  for (const chunk of chunks) {
    const placeholders = chunk.map(() => '?').join(', ');

    const sql = `
      SELECT
        TRIM(CLAVE) AS CLAVE,
        TRIM(NOMBRE) AS NOMBRE,
        TRIM(CUENTA_CONTABLE) AS CUENTA_CONTABLE
      FROM ${tablaClientes}
      WHERE TRIM(CLAVE) IN (${placeholders})
    `;

    let rows;
    try {
      rows = await query(configSae, sql, chunk);
    } catch (error) {
      throw new Error(
        `Error en buscarClientesSaeEnBloque (${tablaClientes}.CLAVE max ${maxLenClave}): ${error.message || error}`
      );
    }

    for (const row of rows) {
      const key = normalizarClaveCliente(row.CLAVE);
      if (!mapa.has(key)) {
        mapa.set(key, row);
      }
    }
  }

  return mapa;
}

async function generarVistaPreviaIngresos(configCoi, configSae, anioTabla) {
  const tablaAux = obtenerNombreTablaAuxiliar(anioTabla);
  const { empresa, tablaFacturas, tablaClientes } = obtenerTablasSae(configSae);
  const maxLenNumCta = (await obtenerLongitudCampo(configCoi, tablaAux, 'NUM_CTA')) || 20;
  console.log(`COI: ${tablaAux}.NUM_CTA max length = ${maxLenNumCta}`);
  console.log(`SAE: empresa seleccionada = ${empresa}`);

  const movimientos = await obtenerMovimientosIngreso(configCoi, anioTabla);

  const movimientosNormalizados = movimientos.map(mov => ({
    ...mov,
    FOLIO_FACTURA_LIMPIO: limpiarFolio(mov.FOLIO_FACTURA)
  }));

  const foliosUnicos = [...new Set(
    movimientosNormalizados
      .map(x => x.FOLIO_FACTURA_LIMPIO)
      .filter(Boolean)
  )];

  console.log(`Movimientos COI: ${movimientosNormalizados.length}`);
  console.log(`Folios únicos detectados: ${foliosUnicos.length}`);

  let mapaFacturas = new Map();
  let errorFacturas = null;
  try {
    mapaFacturas = await buscarFacturasSaeEnBloque(configSae, tablaFacturas, foliosUnicos);
  } catch (error) {
    errorFacturas = error.message || String(error);
    console.error('Error buscando facturas SAE:', error);
  }

  const clavesClienteUnicas = [...new Set(
    [...mapaFacturas.values()]
      .map(f => normalizarClaveCliente(f.CVE_CLPV))
      .filter(Boolean)
  )];

  console.log(`Facturas encontradas en SAE: ${mapaFacturas.size}`);
  console.log(`Clientes únicos detectados: ${clavesClienteUnicas.length}`);

  let mapaClientes = new Map();
  let errorClientes = null;
  try {
    mapaClientes = await buscarClientesSaeEnBloque(configSae, tablaClientes, clavesClienteUnicas);
  } catch (error) {
    errorClientes = error.message || String(error);
    console.error('Error buscando clientes SAE:', error);
  }

  console.log(`Clientes encontrados en SAE: ${mapaClientes.size}`);

  const resultados = [];
  const erroresDetallados = [];

  for (const mov of movimientosNormalizados) {
    const folio = mov.FOLIO_FACTURA_LIMPIO;

    if (errorFacturas) {
      resultados.push({
        ...mov,
        FOLIO_FACTURA: folio || null,
        FACTURA_SAE_TIPO: null,
        FACTURA_SAE_DOC: null,
        CVE_CLPV: null,
        CLIENTE_SAE_CLAVE: null,
        CLIENTE_SAE_NOMBRE: null,
        CUENTA_SAE: null,
        CUENTA_FORMATEADA: null,
        ESTATUS: `Error al buscar facturas SAE: ${errorFacturas}`,
        REQUIERE_ACTUALIZACION: false
      });
      continue;
    }

    if (!folio) {
      resultados.push({
        ...mov,
        FOLIO_FACTURA: null,
        FACTURA_SAE_TIPO: null,
        FACTURA_SAE_DOC: null,
        CVE_CLPV: null,
        CLIENTE_SAE_CLAVE: null,
        CLIENTE_SAE_NOMBRE: null,
        CUENTA_SAE: null,
        CUENTA_FORMATEADA: null,
        ESTATUS: 'No se pudo extraer folio factura',
        REQUIERE_ACTUALIZACION: false
      });

      erroresDetallados.push({
        tipo: 'NO_FOLIO_EXTRAIDO',
        NUM_POLIZ: mov.NUM_POLIZ,
        PERIODO: mov.PERIODO,
        EJERCICIO: mov.EJERCICIO,
        NUM_PART: mov.NUM_PART,
        CONCEP_PO: mov.CONCEP_PO,
        mensaje: 'No se pudo extraer el numero de folio del concepto'
      });
      continue;
    }

    const factura = mapaFacturas.get(folio);

    if (!factura) {
      resultados.push({
        ...mov,
        FOLIO_FACTURA: folio,
        FACTURA_SAE_TIPO: null,
        FACTURA_SAE_DOC: null,
        CVE_CLPV: null,
        CLIENTE_SAE_CLAVE: null,
        CLIENTE_SAE_NOMBRE: null,
        CUENTA_SAE: null,
        CUENTA_FORMATEADA: null,
        ESTATUS: 'Factura no encontrada en SAE',
        REQUIERE_ACTUALIZACION: false
      });

      erroresDetallados.push({
        tipo: 'FACTURA_NO_ENCONTRADA',
        NUM_POLIZ: mov.NUM_POLIZ,
        PERIODO: mov.PERIODO,
        EJERCICIO: mov.EJERCICIO,
        NUM_PART: mov.NUM_PART,
        FOLIO_BUSCADO: folio,
        CONCEP_PO: mov.CONCEP_PO,
        mensaje: `Factura con folio ${folio} no encontrada en SAE`
      });
      continue;
    }

    const claveCliente = normalizarClaveCliente(factura.CVE_CLPV);

    if (errorClientes) {
      resultados.push({
        ...mov,
        FOLIO_FACTURA: folio,
        FACTURA_SAE_TIPO: factura.TIP_DOC,
        FACTURA_SAE_DOC: factura.CVE_DOC,
        CVE_CLPV: claveCliente,
        CLIENTE_SAE_CLAVE: null,
        CLIENTE_SAE_NOMBRE: null,
        CUENTA_SAE: null,
        CUENTA_FORMATEADA: null,
        ESTATUS: `Error al buscar clientes SAE: ${errorClientes}`,
        REQUIERE_ACTUALIZACION: false
      });
      continue;
    }

    const cliente = mapaClientes.get(claveCliente);

    if (!cliente) {
      resultados.push({
        ...mov,
        FOLIO_FACTURA: folio,
        FACTURA_SAE_TIPO: factura.TIP_DOC,
        FACTURA_SAE_DOC: factura.CVE_DOC,
        CVE_CLPV: claveCliente,
        CLIENTE_SAE_CLAVE: null,
        CLIENTE_SAE_NOMBRE: null,
        CUENTA_SAE: null,
        CUENTA_FORMATEADA: null,
        ESTATUS: 'Cliente de factura no encontrado',
        REQUIERE_ACTUALIZACION: false
      });

      erroresDetallados.push({
        tipo: 'CLIENTE_NO_ENCONTRADO',
        NUM_POLIZ: mov.NUM_POLIZ,
        PERIODO: mov.PERIODO,
        EJERCICIO: mov.EJERCICIO,
        NUM_PART: mov.NUM_PART,
        FOLIO_FACTURA: folio,
        CVE_CLPV_BUSCADA: claveCliente,
        CONCEP_PO: mov.CONCEP_PO,
        mensaje: `Cliente con clave ${claveCliente} no encontrado en SAE`
      });
      continue;
    }

    const cuentaFormateada = formatearCuentaContable(cliente.CUENTA_CONTABLE, maxLenNumCta);

    if (!cuentaFormateada) {
      resultados.push({
        ...mov,
        FOLIO_FACTURA: folio,
        FACTURA_SAE_TIPO: factura.TIP_DOC,
        FACTURA_SAE_DOC: factura.CVE_DOC,
        CVE_CLPV: claveCliente,
        CLIENTE_SAE_CLAVE: cliente.CLAVE,
        CLIENTE_SAE_NOMBRE: cliente.NOMBRE,
        CUENTA_SAE: cliente.CUENTA_CONTABLE,
        CUENTA_FORMATEADA: null,
        ESTATUS: 'Cuenta SAE inválida',
        REQUIERE_ACTUALIZACION: false
      });

      erroresDetallados.push({
        tipo: 'CUENTA_INVALIDA',
        NUM_POLIZ: mov.NUM_POLIZ,
        PERIODO: mov.PERIODO,
        EJERCICIO: mov.EJERCICIO,
        NUM_PART: mov.NUM_PART,
        FOLIO_FACTURA: folio,
        CLIENTE_CLAVE: cliente.CLAVE,
        CUENTA_SAE: cliente.CUENTA_CONTABLE,
        CONCEP_PO: mov.CONCEP_PO,
        mensaje: `Cuenta SAE ${cliente.CUENTA_CONTABLE} no válida para formatear`
      });
      continue;
    }

    const cuentaActual = String(mov.NUM_CTA || '').trim();
    const requiereActualizacion = cuentaActual !== cuentaFormateada;

    resultados.push({
      ...mov,
      FOLIO_FACTURA: folio,
      FACTURA_SAE_TIPO: factura.TIP_DOC,
      FACTURA_SAE_DOC: factura.CVE_DOC,
      CVE_CLPV: claveCliente,
      CLIENTE_SAE_CLAVE: cliente.CLAVE,
      CLIENTE_SAE_NOMBRE: cliente.NOMBRE,
      CUENTA_SAE: cliente.CUENTA_CONTABLE,
      CUENTA_FORMATEADA: cuentaFormateada,
      ESTATUS: requiereActualizacion ? 'Requiere actualización' : 'Correcta',
      REQUIERE_ACTUALIZACION: requiereActualizacion
    });
  }

  return {
    resultados,
    errores: erroresDetallados
  };
}

async function actualizarRegistrosIngresos(configCoi, anioTabla, items = []) {
  const tablaAux = obtenerNombreTablaAuxiliar(anioTabla);
  const maxLenNumCta = (await obtenerLongitudCampo(configCoi, tablaAux, 'NUM_CTA')) || 20;

  const sqlUpdate = `
    UPDATE ${tablaAux}
    SET NUM_CTA = ?
    WHERE TIPO_POLI = ?
      AND NUM_POLIZ = ?
      AND PERIODO = ?
      AND EJERCICIO = ?
      AND NUM_PART = ?
  `;

  const resultados = [];

  for (const item of items) {
    if (!item.REQUIERE_ACTUALIZACION || !item.CUENTA_FORMATEADA) {
      resultados.push({
        ...item,
        UPDATE_RESULT: 'Omitido'
      });
      continue;
    }

    try {
      const cuentaParaActualizar = formatearCuentaContable(item.CUENTA_SAE, maxLenNumCta) ||
        String(item.CUENTA_FORMATEADA || '').slice(0, maxLenNumCta);

      await execute(configCoi, sqlUpdate, [
        cuentaParaActualizar,
        item.TIPO_POLI,
        item.NUM_POLIZ,
        item.PERIODO,
        item.EJERCICIO,
        item.NUM_PART
      ]);

      resultados.push({
        ...item,
        UPDATE_RESULT: 'Actualizado'
      });
    } catch (error) {
      resultados.push({
        ...item,
        UPDATE_RESULT: `Error: ${error.message || String(error)}`
      });
    }
  }

  return resultados;
}

module.exports = {
  generarVistaPreviaIngresos,
  actualizarRegistrosIngresos
};
