import { Cita, Fiado, MovimientoFiado, RespaldoCompleto } from '../src/types';

export function parseTimestamp(value?: string): number;
export function getFallbackCargoId(fiadoId: string): string;
export function obtenerMovimientosConciliados(fiado: Fiado): MovimientoFiado[];
export function normalizarFiado(fiado: Fiado): Fiado;
export function reconciliarFiado(
  base: Fiado | undefined,
  incoming: Fiado | undefined,
  prefer?: 'base' | 'incoming'
): Fiado;
export function reconciliarCita(
  base: Cita | undefined,
  incoming: Cita | undefined,
  prefer?: 'base' | 'incoming'
): Cita;
export function mergeAgendaPayloads(
  base: Partial<RespaldoCompleto> & { empty?: boolean } | null | undefined,
  incoming: Partial<RespaldoCompleto> & { empty?: boolean } | null | undefined,
  options?: { prefer?: 'base' | 'incoming' }
): RespaldoCompleto & { empty?: boolean };
export function hayCambiosRespectoABase(
  base: Partial<RespaldoCompleto> & { empty?: boolean } | null | undefined,
  merged: RespaldoCompleto
): boolean;
