// shared/agendaMerge.js
// Fuente única de verdad para unificación y recálculo determinístico de Citas y Fiados.
// Compartido entre Frontend (HttpAgendaStorage), Backend (server.js) y sync-daemon.js.

/**
 * Parsea un timestamp ISO de forma segura (retorna 0 si no existe o es inválido).
 */
export function parseTimestamp(value) {
  if (!value || typeof value !== 'string') return 0;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * Genera el ID determinístico de cargo inicial para fiados heredados sin array `movimientos`.
 */
export function getFallbackCargoId(fiadoId) {
  return `cargo-init-${fiadoId}`;
}

/**
 * Extrae y ordena movimientos conciliados de un único objeto Fiado (uso en UI y normalización).
 */
export function obtenerMovimientosConciliados(fiado) {
  if (!fiado || typeof fiado !== 'object') return [];

  const eliminados = new Set(
    Array.isArray(fiado.movimientosEliminados) ? fiado.movimientosEliminados : []
  );
  const movsMap = new Map();

  if (Array.isArray(fiado.movimientos)) {
    fiado.movimientos.forEach((m) => {
      if (m && m.id && !eliminados.has(m.id)) {
        movsMap.set(m.id, {
          ...m,
          montoRD: Number(m.montoRD) || 0,
        });
      }
    });
  }

  const tieneCargoExplicito = Array.from(movsMap.values()).some((m) => m.tipo === 'cargo');

  if (!tieneCargoExplicito) {
    const abonosArr = Array.isArray(fiado.abonos) ? fiado.abonos : [];
    const totalAbonadoLegacy = abonosArr.reduce((sum, a) => sum + (Number(a?.montoRD) || 0), 0);
    const deudaInicial =
      fiado.montoOriginalRD !== undefined
        ? Number(fiado.montoOriginalRD) || 0
        : (Number(fiado.montoRD) || 0) + totalAbonadoLegacy;

    const initId = getFallbackCargoId(fiado.id);
    if (!eliminados.has(initId) && deudaInicial >= 0) {
      movsMap.set(initId, {
        id: initId,
        tipo: 'cargo',
        montoRD: deudaInicial,
        concepto: fiado.concepto || 'Apertura de cuenta',
        fecha: fiado.fecha || '',
        creadoEn: fiado.fecha ? `${fiado.fecha}T00:00:00.000Z` : '',
        ...(fiado.notas ? { notas: fiado.notas } : {}),
      });
    }
  }

  if (Array.isArray(fiado.abonos)) {
    fiado.abonos.forEach((a) => {
      if (a && a.id && !eliminados.has(a.id) && !movsMap.has(a.id)) {
        movsMap.set(a.id, {
          id: a.id,
          tipo: 'abono',
          montoRD: Number(a.montoRD) || 0,
          fecha: a.fecha || '',
          creadoEn: a.creadoEn || '',
          ...(a.notas ? { notas: a.notas } : {}),
        });
      }
    });
  }

  return ordenarMovimientos(Array.from(movsMap.values()));
}

function ordenarMovimientos(movs) {
  return [...movs].sort((a, b) => {
    const fechaCmp = (a.fecha || '').localeCompare(b.fecha || '');
    if (fechaCmp !== 0) return fechaCmp;
    const tA = parseTimestamp(a.creadoEn);
    const tB = parseTimestamp(b.creadoEn);
    if (tA !== tB) return tA - tB;
    // Cargos antes que abonos si comparten fecha y carecen de timestamp distinto
    if (a.tipo !== b.tipo) return a.tipo === 'cargo' ? -1 : 1;
    return 0;
  });
}

/**
 * Recalcula los campos derivados de un Fiado a partir de su lista de movimientos y metadatos.
 */
export function finalizarFiado(baseMetadata, movimientos, eliminadosSet, saldadoFlag, maxTimestampMs) {
  const movsOrdenados = ordenarMovimientos(movimientos);
  const cargos = movsOrdenados.filter((m) => m.tipo === 'cargo');
  const abonos = movsOrdenados.filter((m) => m.tipo === 'abono');

  const totalCargado = cargos.reduce((sum, c) => sum + (Number(c.montoRD) || 0), 0);
  const totalAbonado = abonos.reduce((sum, a) => sum + (Number(a.montoRD) || 0), 0);
  const saldoCalculado = Math.max(0, totalCargado - totalAbonado);

  const abonosSincronizados = abonos.map((a) => ({
    id: a.id,
    montoRD: Number(a.montoRD) || 0,
    fecha: a.fecha || '',
    creadoEn: a.creadoEn || '',
    ...(a.notas ? { notas: a.notas } : {}),
  }));

  const saldadoFinal =
    totalCargado > 0 && saldoCalculado === 0 ? true : Boolean(saldadoFlag);

  const resultado = {
    ...baseMetadata,
    montoRD: saldoCalculado,
    montoOriginalRD: totalCargado,
    saldado: saldadoFinal,
    movimientos: movsOrdenados,
    abonos: abonosSincronizados,
  };

  if (eliminadosSet && eliminadosSet.size > 0) {
    resultado.movimientosEliminados = Array.from(eliminadosSet).slice(-500);
  }

  if (maxTimestampMs > 0 && !resultado.actualizadoEn) {
    resultado.actualizadoEn = new Date(maxTimestampMs).toISOString();
  }

  return resultado;
}

/**
 * Normaliza un único Fiado asegurando consistencia interna entre montoRD, montoOriginalRD, abonos y movimientos.
 */
export function normalizarFiado(fiado) {
  if (!fiado || typeof fiado !== 'object') return fiado;
  const eliminados = new Set(
    Array.isArray(fiado.movimientosEliminados) ? fiado.movimientosEliminados : []
  );
  const movs = obtenerMovimientosConciliados(fiado);
  return finalizarFiado(
    fiado,
    movs,
    eliminados,
    Boolean(fiado.saldado),
    parseTimestamp(fiado.actualizadoEn)
  );
}

/**
 * Concilia dos versiones de un mismo Fiado (por ID) uniendo cargos y abonos sin pérdida ni corrupción.
 */
export function reconciliarFiado(base, incoming, prefer = 'base') {
  if (!base) return normalizarFiado(incoming);
  if (!incoming) return normalizarFiado(base);

  const eliminados = new Set([
    ...(Array.isArray(base.movimientosEliminados) ? base.movimientosEliminados : []),
    ...(Array.isArray(incoming.movimientosEliminados) ? incoming.movimientosEliminados : []),
  ]);

  const timeBase = parseTimestamp(base.actualizadoEn);
  const timeInc = parseTimestamp(incoming.actualizadoEn);

  let winner = prefer === 'incoming' ? incoming : base;
  if (timeInc > timeBase) winner = incoming;
  else if (timeBase > timeInc) winner = base;

  const baseTieneCargoExplicito =
    Array.isArray(base.movimientos) && base.movimientos.some((m) => m && m.tipo === 'cargo');
  const incTieneCargoExplicito =
    Array.isArray(incoming.movimientos) &&
    incoming.movimientos.some((m) => m && m.tipo === 'cargo');

  const movsMap = new Map();

  const agregarSiValido = (m) => {
    if (!m || !m.id || eliminados.has(m.id)) return;
    const prev = movsMap.get(m.id);
    if (!prev) {
      movsMap.set(m.id, { ...m, montoRD: Number(m.montoRD) || 0 });
    } else {
      const tPrev = parseTimestamp(prev.creadoEn);
      const tCur = parseTimestamp(m.creadoEn);
      if (tCur >= tPrev) {
        movsMap.set(m.id, { ...m, montoRD: Number(m.montoRD) || 0 });
      }
    }
  };

  // Cargar movimientos explícitos de base y luego incoming (incoming gana ante mismo ID/timestamp)
  if (Array.isArray(base.movimientos)) {
    base.movimientos.forEach((m) => {
      if (m && (m.tipo !== 'cargo' || baseTieneCargoExplicito)) {
        agregarSiValido(m);
      }
    });
  }
  if (Array.isArray(incoming.movimientos)) {
    incoming.movimientos.forEach((m) => {
      if (m && (m.tipo !== 'cargo' || incTieneCargoExplicito)) {
        agregarSiValido(m);
      }
    });
  }

  // Si NINGUNO tiene cargos explícitos, reconstruir único cargo inicial determinístico del ganador
  if (!baseTieneCargoExplicito && !incTieneCargoExplicito) {
    const movsSource = obtenerMovimientosConciliados({
      ...winner,
      movimientosEliminados: Array.from(eliminados),
    });
    movsSource.forEach(agregarSiValido);
  }

  // Unir siempre todos los abonos heredados por ID
  [...(Array.isArray(base.abonos) ? base.abonos : []), ...(Array.isArray(incoming.abonos) ? incoming.abonos : [])].forEach(
    (a) => {
      if (a && a.id && !eliminados.has(a.id) && !movsMap.has(a.id)) {
        movsMap.set(a.id, {
          id: a.id,
          tipo: 'abono',
          montoRD: Number(a.montoRD) || 0,
          fecha: a.fecha || '',
          creadoEn: a.creadoEn || '',
          ...(a.notas ? { notas: a.notas } : {}),
        });
      }
    }
  );

  const movsUnidos = Array.from(movsMap.values());

  // Determinar estado saldado para registros legacy sin timestamp o con cargos más recientes
  let saldadoFlag;
  if (timeBase === 0 && timeInc === 0) {
    // Legacy sin actualizadoEn: evitar que un snapshot viejo saldado:false resucite un pago ya cobrado
    saldadoFlag = Boolean(base.saldado || incoming.saldado);
  } else {
    saldadoFlag = Boolean(winner.saldado);
    // Si winner estaba saldado pero el otro dispositivo agregó un cargo nuevo posterior, reabrir deuda
    if (saldadoFlag) {
      const timeWinner = parseTimestamp(winner.actualizadoEn);
      const hayCargoMasReciente = movsUnidos.some(
        (m) => m.tipo === 'cargo' && parseTimestamp(m.creadoEn) > timeWinner
      );
      if (hayCargoMasReciente) {
        saldadoFlag = false;
      }
    }
  }

  const maxTs = Math.max(timeBase, timeInc);
  const metadataBase = {
    ...winner,
    ...(maxTs > 0 ? { actualizadoEn: new Date(maxTs).toISOString() } : {}),
    clienteTelefono: winner.clienteTelefono || base.clienteTelefono || incoming.clienteTelefono,
  };

  return finalizarFiado(metadataBase, movsUnidos, eliminados, saldadoFlag, maxTs);
}

/**
 * Concilia dos versiones de una misma Cita priorizando `actualizadoEn` y luego `creadoEn`.
 */
export function reconciliarCita(base, incoming, prefer = 'base') {
  if (!base) return incoming;
  if (!incoming) return base;

  const actBase = parseTimestamp(base.actualizadoEn);
  const actInc = parseTimestamp(incoming.actualizadoEn);

  if (actBase > 0 || actInc > 0) {
    if (actInc > actBase) return incoming;
    if (actBase > actInc) return base;
    return prefer === 'incoming' ? incoming : base;
  }

  const creBase = parseTimestamp(base.creadoEn);
  const creInc = parseTimestamp(incoming.creadoEn);
  if (creInc > creBase) return incoming;
  if (creBase > creInc) return base;
  return prefer === 'incoming' ? incoming : base;
}

/**
 * Une dos respaldos completos (servidor + cliente o servidor + local) respetando lápidas y recálculos.
 */
export function mergeAgendaPayloads(base, incoming, options = {}) {
  const prefer = options.prefer || 'base';
  const baseSafe = base && !base.empty ? base : null;
  const incSafe = incoming && !incoming.empty ? incoming : null;

  if (!baseSafe && !incSafe) return { empty: true };

  const sourceA = baseSafe || {};
  const sourceB = incSafe || {};

  const citasEliminadasSet = new Set([
    ...(Array.isArray(sourceA.citasEliminadas) ? sourceA.citasEliminadas : []),
    ...(Array.isArray(sourceB.citasEliminadas) ? sourceB.citasEliminadas : []),
  ]);

  const fiadosEliminadosSet = new Set([
    ...(Array.isArray(sourceA.fiadosEliminados) ? sourceA.fiadosEliminados : []),
    ...(Array.isArray(sourceB.fiadosEliminados) ? sourceB.fiadosEliminados : []),
  ]);

  const citasMap = new Map();
  (Array.isArray(sourceA.citas) ? sourceA.citas : []).forEach((c) => {
    if (c && c.id && !citasEliminadasSet.has(c.id)) {
      citasMap.set(c.id, c);
    }
  });
  (Array.isArray(sourceB.citas) ? sourceB.citas : []).forEach((c) => {
    if (c && c.id && !citasEliminadasSet.has(c.id)) {
      const prev = citasMap.get(c.id);
      citasMap.set(c.id, prev ? reconciliarCita(prev, c, prefer) : c);
    }
  });

  const fiadosMap = new Map();
  (Array.isArray(sourceA.fiados) ? sourceA.fiados : []).forEach((f) => {
    if (f && f.id && !fiadosEliminadosSet.has(f.id)) {
      fiadosMap.set(f.id, normalizarFiado(f));
    }
  });
  (Array.isArray(sourceB.fiados) ? sourceB.fiados : []).forEach((f) => {
    if (f && f.id && !fiadosEliminadosSet.has(f.id)) {
      const prev = fiadosMap.get(f.id);
      fiadosMap.set(f.id, prev ? reconciliarFiado(prev, f, prefer) : normalizarFiado(f));
    }
  });

  const servA = Array.isArray(sourceA.servicios) ? sourceA.servicios : [];
  const servB = Array.isArray(sourceB.servicios) ? sourceB.servicios : [];
  let servicios = servA.length > 0 ? servA : servB;
  if (prefer === 'incoming' && servB.length > 0) {
    servicios = servB;
  }

  return {
    version: sourceB.version || sourceA.version || '1.0',
    fechaRespaldo: new Date().toISOString(),
    citas: Array.from(citasMap.values()),
    servicios,
    fiados: Array.from(fiadosMap.values()),
    citasEliminadas: Array.from(citasEliminadasSet).slice(-2000),
    fiadosEliminados: Array.from(fiadosEliminadosSet).slice(-2000),
  };
}

/**
 * Determina si el respaldo fusionado contiene cambios relevantes respecto al respaldo base del servidor.
 */
export function hayCambiosRespectoABase(base, merged) {
  if (!base || base.empty) {
    return Boolean(merged && !merged.empty && (merged.citas?.length || merged.fiados?.length));
  }
  const sCitas = Array.isArray(base.citas) ? base.citas : [];
  const sFiados = Array.isArray(base.fiados) ? base.fiados : [];
  const sElimCitas = Array.isArray(base.citasEliminadas) ? base.citasEliminadas.length : 0;
  const sElimFiados = Array.isArray(base.fiadosEliminados) ? base.fiadosEliminados.length : 0;

  if (
    merged.citas.length !== sCitas.length ||
    merged.fiados.length !== sFiados.length ||
    (merged.citasEliminadas?.length || 0) > sElimCitas ||
    (merged.fiadosEliminados?.length || 0) > sElimFiados
  ) {
    return true;
  }

  const sCitasMap = new Map(sCitas.map((c) => [c.id, c]));
  for (const c of merged.citas) {
    const sc = sCitasMap.get(c.id);
    if (!sc) return true;
    const tM = parseTimestamp(c.actualizadoEn || c.creadoEn);
    const tS = parseTimestamp(sc.actualizadoEn || sc.creadoEn);
    if (tM > tS || c.estado !== sc.estado || c.fecha !== sc.fecha || c.hora !== sc.hora) {
      return true;
    }
  }

  const sFiadosMap = new Map(sFiados.map((f) => [f.id, f]));
  for (const f of merged.fiados) {
    const sf = sFiadosMap.get(f.id);
    if (!sf) return true;
    const tM = parseTimestamp(f.actualizadoEn);
    const tS = parseTimestamp(sf.actualizadoEn);
    const movsM = Array.isArray(f.movimientos) ? f.movimientos.length : 0;
    const movsS = Array.isArray(sf.movimientos) ? sf.movimientos.length : 0;
    if (tM > tS || movsM !== movsS || f.montoRD !== sf.montoRD || f.saldado !== sf.saldado) {
      return true;
    }
  }

  return false;
}
