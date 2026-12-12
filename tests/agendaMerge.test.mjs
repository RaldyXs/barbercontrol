import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mergeAgendaPayloads,
  normalizarFiado,
  reconciliarFiado,
  reconciliarCita,
  hayCambiosRespectoABase,
} from '../shared/agendaMerge.js';

test('Fiado pagado en teléfono no resucita ante snapshot viejo de Render', () => {
  const serverViejo = {
    id: 'f-1',
    clienteNombre: 'Carlos',
    montoRD: 1000,
    concepto: 'Corte',
    fecha: '2026-10-18',
    saldado: false,
  };

  const telefonoPagado = {
    id: 'f-1',
    clienteNombre: 'Carlos',
    montoRD: 0,
    montoOriginalRD: 1000,
    concepto: 'Corte',
    fecha: '2026-10-18',
    saldado: true,
    actualizadoEn: '2026-12-10T15:00:00.000Z',
    movimientos: [
      { id: 'cargo-init-f-1', tipo: 'cargo', montoRD: 1000, fecha: '2026-10-18', creadoEn: '2026-10-18T10:00:00.000Z' },
      { id: 'abono-1', tipo: 'abono', montoRD: 1000, fecha: '2026-12-10', creadoEn: '2026-12-10T15:00:00.000Z' },
    ],
    abonos: [{ id: 'abono-1', montoRD: 1000, fecha: '2026-12-10', creadoEn: '2026-12-10T15:00:00.000Z' }],
  };

  const merged = reconciliarFiado(serverViejo, telefonoPagado, 'base');
  assert.equal(merged.saldado, true);
  assert.equal(merged.montoRD, 0);
  assert.equal(merged.montoOriginalRD, 1000);
  assert.equal(merged.abonos.length, 1);
  assert.equal(merged.movimientos.length, 2);
});

test('Fiado legacy marcado Cobrar (sin actualizadoEn ni abono) no resucita contra copia saldado:false', () => {
  const serverViejo = {
    id: 'f-legacy',
    clienteNombre: 'Bebe',
    montoRD: 400,
    concepto: 'Corte',
    fecha: '2026-10-24',
    saldado: false,
  };
  const localCobrado = {
    id: 'f-legacy',
    clienteNombre: 'Bebe',
    montoRD: 400,
    concepto: 'Corte',
    fecha: '2026-10-24',
    saldado: true,
  };

  const merged = reconciliarFiado(serverViejo, localCobrado, 'base');
  assert.equal(merged.saldado, true);
  assert.equal(merged.montoRD, 400);
});

test('Movimientos concurrentes offline (cargo en teléfono A + abono en teléfono B) se suman sin pérdida', () => {
  const phoneA = {
    id: 'fiado-michell',
    clienteNombre: 'Michell',
    montoRD: 2900,
    montoOriginalRD: 2900,
    concepto: 'Corte',
    fecha: '2026-10-18',
    saldado: false,
    actualizadoEn: '2026-12-01T10:00:00.000Z',
    movimientos: [
      { id: 'cargo-init-fiado-michell', tipo: 'cargo', montoRD: 2500, fecha: '2026-10-18', creadoEn: '2026-10-18T00:00:00.000Z' },
      { id: 'cargo-2', tipo: 'cargo', montoRD: 400, fecha: '2026-12-01', creadoEn: '2026-12-01T10:00:00.000Z' },
    ],
  };

  const phoneB = {
    id: 'fiado-michell',
    clienteNombre: 'Michell',
    montoRD: 2000,
    montoOriginalRD: 2500,
    concepto: 'Corte',
    fecha: '2026-10-18',
    saldado: false,
    actualizadoEn: '2026-12-01T10:05:00.000Z',
    movimientos: [
      { id: 'cargo-init-fiado-michell', tipo: 'cargo', montoRD: 2500, fecha: '2026-10-18', creadoEn: '2026-10-18T00:00:00.000Z' },
      { id: 'abono-1', tipo: 'abono', montoRD: 500, fecha: '2026-12-01', creadoEn: '2026-12-01T10:05:00.000Z' },
    ],
    abonos: [{ id: 'abono-1', montoRD: 500, fecha: '2026-12-01', creadoEn: '2026-12-01T10:05:00.000Z' }],
  };

  const merged = reconciliarFiado(phoneA, phoneB, 'incoming');
  assert.equal(merged.montoOriginalRD, 2900);
  assert.equal(merged.montoRD, 2400);
  assert.equal(merged.saldado, false);
  assert.equal(merged.movimientos.length, 3);
  assert.equal(merged.abonos.length, 1);
});

test('Payload viejo sin movimientos (ej. Chubi pre-23-oct) no corrompe ni duplica cargos existentes', () => {
  const chubiActual = {
    id: 'fiado-1792302495405',
    clienteNombre: 'Chubi',
    montoRD: 1600,
    montoOriginalRD: 2400,
    concepto: 'Corte de cabello',
    fecha: '2026-10-18',
    saldado: false,
    abonos: [{ id: 'abono-1792773356655', montoRD: 800, fecha: '2026-10-23', creadoEn: '2026-10-23T16:35:56.655Z' }],
    movimientos: [
      { id: 'cargo-chubi-1', tipo: 'cargo', montoRD: 1600, concepto: '4 corte', fecha: '2026-10-18', creadoEn: '2026-10-18T20:00:00.000Z' },
      { id: 'cargo-chubi-2', tipo: 'cargo', montoRD: 800, concepto: '2 corte', fecha: '2026-10-18', creadoEn: '2026-10-18T20:05:00.000Z' },
      { id: 'abono-1792773356655', tipo: 'abono', montoRD: 800, fecha: '2026-10-23', creadoEn: '2026-10-23T16:35:56.655Z' },
    ],
  };

  const chubiStaleSafari = {
    id: 'fiado-1792302495405',
    clienteNombre: 'Chubi',
    montoRD: 2400,
    concepto: 'Corte de cabello',
    fecha: '2026-10-18',
    saldado: false,
  };

  const merged = reconciliarFiado(chubiActual, chubiStaleSafari, 'incoming');
  assert.equal(merged.montoOriginalRD, 2400);
  assert.equal(merged.montoRD, 1600);
  assert.equal(merged.abonos.length, 1);
  assert.equal(merged.movimientos.length, 3);
});

test('Eliminar abono y Reabrir cuenta via movimientosEliminados no resucitan al sincronizar', () => {
  const saldado = {
    id: 'f-reopen',
    clienteNombre: 'Pedro',
    montoRD: 0,
    montoOriginalRD: 500,
    concepto: 'Corte',
    fecha: '2026-12-01',
    saldado: true,
    actualizadoEn: '2026-12-01T12:00:00.000Z',
    movimientos: [
      { id: 'cargo-init-f-reopen', tipo: 'cargo', montoRD: 500, fecha: '2026-12-01', creadoEn: '2026-12-01T10:00:00.000Z' },
      { id: 'abono-saldo-1', tipo: 'abono', montoRD: 500, fecha: '2026-12-01', creadoEn: '2026-12-01T12:00:00.000Z' },
    ],
  };

  const reabierto = {
    id: 'f-reopen',
    clienteNombre: 'Pedro',
    montoRD: 500,
    montoOriginalRD: 500,
    concepto: 'Corte',
    fecha: '2026-12-01',
    saldado: false,
    actualizadoEn: '2026-12-01T13:00:00.000Z',
    movimientos: [
      { id: 'cargo-init-f-reopen', tipo: 'cargo', montoRD: 500, fecha: '2026-12-01', creadoEn: '2026-12-01T10:00:00.000Z' },
    ],
    movimientosEliminados: ['abono-saldo-1'],
  };

  const merged = reconciliarFiado(saldado, reabierto, 'base');
  assert.equal(merged.saldado, false);
  assert.equal(merged.montoRD, 500);
  assert.equal(merged.movimientos.length, 1);
  assert.deepEqual(merged.movimientosEliminados, ['abono-saldo-1']);
});

test('Cita editada con actualizadoEn no es pisada por copia vieja con mismo creadoEn', () => {
  const atendida = {
    id: 'cita-1',
    clienteNombre: 'Luis',
    clienteTelefono: '',
    servicioId: 'corte-clasico',
    fecha: '2026-11-27',
    hora: '10:00',
    duracionMinutos: 30,
    precioCobradoRD: 400,
    estado: 'atendido',
    creadoEn: '2026-11-27T10:00:00.000Z',
    actualizadoEn: '2026-11-27T11:00:00.000Z',
  };

  const copiaVieja = {
    ...atendida,
    estado: 'pendiente',
  };
  delete copiaVieja.actualizadoEn;

  const merged = reconciliarCita(atendida, copiaVieja, 'incoming');
  assert.equal(merged.estado, 'atendido');
});

test('mergeAgendaPayloads respeta fiadosEliminados y detecta novedades', () => {
  const server = {
    version: '1.0',
    citas: [],
    servicios: [{ id: 's1', nombre: 'Corte', precioRD: 400, duracionMinutos: 30 }],
    fiados: [{ id: 'f-del', clienteNombre: 'Borrado', montoRD: 300, concepto: 'Corte', fecha: '2026-10-18', saldado: false }],
    citasEliminadas: [],
    fiadosEliminados: [],
  };

  const local = {
    version: '1.0',
    citas: [],
    servicios: [],
    fiados: [],
    citasEliminadas: [],
    fiadosEliminados: ['f-del'],
  };

  const merged = mergeAgendaPayloads(server, local, { prefer: 'incoming' });
  assert.equal(merged.fiados.length, 0);
  assert.ok(merged.fiadosEliminados.includes('f-del'));
  assert.equal(hayCambiosRespectoABase(server, merged), true);
});

test('normalizarFiado mantiene saldado:true de registros legacy como Antoni', () => {
  const antoni = normalizarFiado({
    id: 'fiado-1792788328811',
    clienteNombre: 'Antoni',
    montoRD: 5400,
    montoOriginalRD: 5400,
    concepto: 'Corte de cabello',
    fecha: '2026-10-23',
    saldado: true,
    movimientos: [
      { id: 'c1', tipo: 'cargo', montoRD: 600, fecha: '2026-10-23', creadoEn: '2026-10-23T20:45:28.810Z' },
      { id: 'c2', tipo: 'cargo', montoRD: 4000, fecha: '2026-10-25', creadoEn: '2026-10-25T14:51:06.195Z' },
      { id: 'c3', tipo: 'cargo', montoRD: 800, fecha: '2026-10-30', creadoEn: '2026-10-30T05:15:55.027Z' },
    ],
  });

  assert.equal(antoni.saldado, true);
  assert.equal(antoni.montoRD, 5400);
  assert.equal(antoni.montoOriginalRD, 5400);
});
