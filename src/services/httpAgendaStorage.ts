import { IAgendaStorage } from './storage.interface';
import { RespaldoCompleto, Cita, Fiado } from '../types';
import {
  mergeAgendaPayloads,
  normalizarFiado,
  hayCambiosRespectoABase,
} from '../../shared/agendaMerge';

const LOCAL_STORAGE_KEY = 'barbercontrol_agenda_v1';
const ELIMINADAS_STORAGE_KEY = 'barbercontrol_citas_eliminadas_v1';
const FIADOS_ELIMINADOS_STORAGE_KEY = 'barbercontrol_fiados_eliminados_v1';
const PENDING_SYNC_KEY = 'barbercontrol_pending_sync';
const SERVER_FETCH_TIMEOUT_MS = 20000;

/**
 * Almacenamiento Híbrido Resiliente (Offline-First + Cloud Sync + Tombstones)
 * Principio SOLID (SRP & DIP):
 * 1. Persistencia dual inmediata: guarda en teléfono (localStorage) y replica en nube (/api/agenda).
 * 2. Conciliación atómica sin pérdidas: usa mergeAgendaPayloads (unión por movimientos + actualizadoEn).
 * 3. Recuperación pendiente: si falla una subida, PENDING_SYNC_KEY se reconcilia y reenvía al reconectar.
 */
export class HttpAgendaStorage implements IAgendaStorage {
  private endpoint: string;

  constructor(endpoint: string = '/api/agenda') {
    this.endpoint = endpoint;
  }

  private getEliminadas(): Set<string> {
    try {
      if (typeof window === 'undefined' || !window.localStorage) return new Set();
      const raw = window.localStorage.getItem(ELIMINADAS_STORAGE_KEY);
      if (!raw) return new Set();
      const arr = JSON.parse(raw);
      return new Set(Array.isArray(arr) ? arr : []);
    } catch {
      return new Set();
    }
  }

  private registrarEliminadas(ids: string[]): void {
    try {
      if (typeof window === 'undefined' || !window.localStorage || ids.length === 0) return;
      const set = this.getEliminadas();
      ids.forEach((id) => set.add(id));
      window.localStorage.setItem(ELIMINADAS_STORAGE_KEY, JSON.stringify(Array.from(set)));
    } catch (e) {
      console.warn('[HttpAgendaStorage] Error guardando IDs eliminados:', e);
    }
  }

  private getFiadosEliminados(): Set<string> {
    try {
      if (typeof window === 'undefined' || !window.localStorage) return new Set();
      const raw = window.localStorage.getItem(FIADOS_ELIMINADOS_STORAGE_KEY);
      if (!raw) return new Set();
      const arr = JSON.parse(raw);
      return new Set(Array.isArray(arr) ? arr : []);
    } catch {
      return new Set();
    }
  }

  public registrarFiadosEliminados(ids: string[]): void {
    try {
      if (typeof window === 'undefined' || !window.localStorage || ids.length === 0) return;
      const set = this.getFiadosEliminados();
      ids.forEach((id) => set.add(id));
      window.localStorage.setItem(FIADOS_ELIMINADOS_STORAGE_KEY, JSON.stringify(Array.from(set)));
    } catch (e) {
      console.warn('[HttpAgendaStorage] Error guardando IDs fiados eliminados:', e);
    }
  }

  private hasPendingSync(): boolean {
    try {
      if (typeof window === 'undefined' || !window.localStorage) return false;
      return window.localStorage.getItem(PENDING_SYNC_KEY) === 'true';
    } catch {
      return false;
    }
  }

  private setPendingSync(pending: boolean): void {
    try {
      if (typeof window === 'undefined' || !window.localStorage) return;
      if (pending) {
        window.localStorage.setItem(PENDING_SYNC_KEY, 'true');
      } else {
        window.localStorage.removeItem(PENDING_SYNC_KEY);
      }
    } catch (_) {}
  }

  /**
   * Lee la copia física de seguridad guardada en el teléfono/navegador (0ms latencia)
   */
  public leerDeLocalStorage(): RespaldoCompleto | null {
    try {
      if (typeof window === 'undefined' || !window.localStorage) return null;
      const cached = window.localStorage.getItem(LOCAL_STORAGE_KEY);
      if (!cached) return null;
      const parsed = JSON.parse(cached);
      if (!parsed || typeof parsed !== 'object') return null;

      const eliminadas = this.getEliminadas();
      const fiadosEliminados = this.getFiadosEliminados();
      const citasLimpias = (Array.isArray(parsed.citas) ? parsed.citas : []).filter(
        (c: Cita) => c && c.id && !eliminadas.has(c.id)
      );
      const fiadosLimpios = (Array.isArray(parsed.fiados) ? parsed.fiados : [])
        .filter((f: Fiado) => f && f.id && !fiadosEliminados.has(f.id))
        .map((f: Fiado) => normalizarFiado(f));

      return {
        version: parsed.version || '1.0',
        fechaRespaldo: parsed.fechaRespaldo || new Date().toISOString(),
        citas: citasLimpias,
        servicios: Array.isArray(parsed.servicios) ? parsed.servicios : [],
        fiados: fiadosLimpios,
        citasEliminadas: Array.from(eliminadas),
        fiadosEliminados: Array.from(fiadosEliminados),
      };
    } catch (e) {
      console.warn('[HttpAgendaStorage] Error leyendo de almacenamiento local:', e);
      return null;
    }
  }

  private guardarEnLocalStorage(datos: RespaldoCompleto): void {
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        window.localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(datos));
      }
    } catch (e) {
      console.warn('[HttpAgendaStorage] Error guardando en almacenamiento local:', e);
    }
  }

  /**
   * Carga datos unificando la memoria local del teléfono y el servidor en la nube.
   */
  async cargar(): Promise<RespaldoCompleto | null> {
    const localData = this.leerDeLocalStorage();
    const pendingSync = this.hasPendingSync();

    try {
      // Timeout generoso de 20s: la UI ya cargó en 0ms desde localStorage, así no aborta en cold starts de Render
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timeoutId = controller
        ? setTimeout(() => controller.abort(), SERVER_FETCH_TIMEOUT_MS)
        : null;

      const resp = await fetch(`${this.endpoint}?_t=${Date.now()}`, {
        cache: 'no-store',
        headers: { 'Cache-Control': 'no-cache, no-store' },
        signal: controller?.signal,
      });

      if (timeoutId) clearTimeout(timeoutId);

      if (resp && resp.ok) {
        const serverData = await resp.json();

        // Si el servidor está vacío o reiniciado
        if (serverData && serverData.empty) {
          if (localData && (localData.citas.length > 0 || localData.fiados.length > 0)) {
            console.log(
              '[HttpAgendaStorage] Servidor vacío detectado. Restaurando datos protegidos del teléfono...'
            );
            const ok = await this.guardarEnServidor(localData);
            this.setPendingSync(!ok);
            return localData;
          }
          return null;
        }

        // Si el servidor respondió con datos
        if (serverData && !serverData.empty) {
          const serverEliminadas = Array.isArray(serverData.citasEliminadas)
            ? serverData.citasEliminadas
            : [];
          if (serverEliminadas.length > 0) {
            this.registrarEliminadas(serverEliminadas);
          }

          const serverFiadosEliminados = Array.isArray(serverData.fiadosEliminados)
            ? serverData.fiadosEliminados
            : [];
          if (serverFiadosEliminados.length > 0) {
            this.registrarFiadosEliminados(serverFiadosEliminados);
          }

          const eliminadas = this.getEliminadas();
          const fiadosEliminados = this.getFiadosEliminados();

          const localConLapidas: RespaldoCompleto | null = localData
            ? {
                ...localData,
                citasEliminadas: Array.from(eliminadas),
                fiadosEliminados: Array.from(fiadosEliminados),
              }
            : null;

          const serverConLapidas: RespaldoCompleto = {
            version: serverData.version || '1.0',
            fechaRespaldo: serverData.fechaRespaldo || new Date().toISOString(),
            citas: Array.isArray(serverData.citas) ? serverData.citas : [],
            servicios: Array.isArray(serverData.servicios) ? serverData.servicios : [],
            fiados: Array.isArray(serverData.fiados) ? serverData.fiados : [],
            citasEliminadas: Array.from(eliminadas),
            fiadosEliminados: Array.from(fiadosEliminados),
          };

          const resultado = mergeAgendaPayloads(serverConLapidas, localConLapidas, {
            prefer: pendingSync ? 'incoming' : 'base',
          });

          this.guardarEnLocalStorage(resultado);

          // Subir al servidor solo si había cambios locales pendientes o novedades que sanan un reinicio
          if (pendingSync || hayCambiosRespectoABase(serverData, resultado)) {
            const ok = await this.guardarEnServidor(resultado);
            this.setPendingSync(!ok);
          }

          return resultado;
        }
      }
    } catch (err) {
      console.warn(
        '[HttpAgendaStorage] Servidor no disponible. Usando datos protegidos del teléfono:',
        err
      );
    }

    if (localData) {
      return localData;
    }

    return null;
  }

  /**
   * Guarda inmediatamente en el teléfono y luego replica en el servidor en la nube
   */
  async guardar(datos: RespaldoCompleto): Promise<boolean> {
    try {
      const previo = this.leerDeLocalStorage();
      if (previo && Array.isArray(previo.citas)) {
        const nuevosIds = new Set((datos.citas || []).map((c) => c.id));
        const eliminadosAhora = previo.citas
          .filter((c) => c && c.id && !nuevosIds.has(c.id))
          .map((c) => c.id);

        if (eliminadosAhora.length > 0) {
          this.registrarEliminadas(eliminadosAhora);
        }
      }
      if (previo && Array.isArray(previo.fiados)) {
        const nuevosFiadosIds = new Set((datos.fiados || []).map((f) => f.id));
        const fiadosEliminadosAhora = previo.fiados
          .filter((f) => f && f.id && !nuevosFiadosIds.has(f.id))
          .map((f) => f.id);

        if (fiadosEliminadosAhora.length > 0) {
          this.registrarFiadosEliminados(fiadosEliminadosAhora);
        }
      }
    } catch (_) {}

    const eliminadas = this.getEliminadas();
    const fiadosEliminados = this.getFiadosEliminados();
    const datosLimpios: RespaldoCompleto = {
      ...datos,
      fechaRespaldo: new Date().toISOString(),
      citas: (datos.citas || []).filter((c) => c && c.id && !eliminadas.has(c.id)),
      fiados: (datos.fiados || [])
        .filter((f) => f && f.id && !fiadosEliminados.has(f.id))
        .map((f) => normalizarFiado(f)),
      citasEliminadas: Array.from(eliminadas).slice(-2000),
      fiadosEliminados: Array.from(fiadosEliminados).slice(-2000),
    };

    // Marcar pendiente antes de red para no perder nada si la app se cierra a mitad del envío
    this.setPendingSync(true);
    this.guardarEnLocalStorage(datosLimpios);

    const ok = await this.guardarEnServidor(datosLimpios);
    if (ok) {
      this.setPendingSync(false);
    }

    return ok;
  }

  private async guardarEnServidor(datos: RespaldoCompleto): Promise<boolean> {
    try {
      const resp = await fetch(this.endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(datos),
      });
      return resp.ok;
    } catch (err) {
      console.warn('[HttpAgendaStorage] Error guardando en servidor nube:', err);
      return false;
    }
  }
}

export const defaultStorage = new HttpAgendaStorage();
