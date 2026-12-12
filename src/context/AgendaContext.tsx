import React, { createContext, useContext, useState, useEffect, useMemo, useRef } from 'react';
import {
  Cita,
  Servicio,
  EstadoCita,
  VistaActiva,
  ResumenCaja,
  Fiado,
  MovimientoFiado,
  AgendaContextType,
} from '../types';
import { SERVICIOS_INICIALES } from '../data/serviciosIniciales';
import {
  getFechaHoyLocal,
  normalizarTexto,
  obtenerMovimientosFiado,
} from '../utils/formatters';
import { normalizarFiado } from '../../shared/agendaMerge';
import { IAgendaStorage } from '../services/storage.interface';
import { defaultStorage } from '../services/httpAgendaStorage';
import { CajaCalculator } from '../services/cajaCalculator';
import { ClienteService } from '../services/clienteService';

const AgendaContext = createContext<AgendaContextType | undefined>(undefined);

function generarIdUnico(prefijo: string): string {
  return `${prefijo}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
}

interface AgendaProviderProps {
  children: React.ReactNode;
  storage?: IAgendaStorage;
}

/**
 * Proveedor de Estado Global de la Agenda
 * Orquesta la UI y delega persistencia y cálculos a servicios especializados (SOLID).
 */
export const AgendaProvider: React.FC<AgendaProviderProps> = ({
  children,
  storage = defaultStorage,
}) => {
  // Carga instantánea de memoria física del teléfono (0ms latencia: cero pantallas en blanco)
  const [servicios, setServicios] = useState<Servicio[]>(() => {
    if (typeof window !== 'undefined') {
      try {
        const local = (storage as any).leerDeLocalStorage?.() || defaultStorage.leerDeLocalStorage?.();
        if (local && Array.isArray(local.servicios) && local.servicios.length > 0) return local.servicios;
      } catch (_) {}
    }
    return SERVICIOS_INICIALES;
  });

  const [citas, setCitas] = useState<Cita[]>(() => {
    if (typeof window !== 'undefined') {
      try {
        const local = (storage as any).leerDeLocalStorage?.() || defaultStorage.leerDeLocalStorage?.();
        if (local && Array.isArray(local.citas)) return local.citas;
      } catch (_) {}
    }
    return [];
  });

  const [fiados, setFiados] = useState<Fiado[]>(() => {
    if (typeof window !== 'undefined') {
      try {
        const local = (storage as any).leerDeLocalStorage?.() || defaultStorage.leerDeLocalStorage?.();
        if (local && Array.isArray(local.fiados)) return local.fiados;
      } catch (_) {}
    }
    return [];
  });

  const [vistaActiva, setVistaActiva] = useState<VistaActiva>('hoy');
  const [fechaSeleccionada, setFechaSeleccionada] = useState<string>(getFechaHoyLocal());

  const [cargandoServidor, setCargandoServidor] = useState<boolean>(true);
  const [guardandoServidor, setGuardandoServidor] = useState<boolean>(false);

  const inicializado = useRef(false);
  // Solo dispara auto-guardado POST cuando hubo una edición real del usuario (nunca al solo abrir la app)
  const hayCambiosLocales = useRef(false);

  const persistirDatos = async (
    citasActuales: Cita[],
    serviciosActuales: Servicio[],
    fiadosActuales: Fiado[]
  ) => {
    try {
      setGuardandoServidor(true);
      let fiadosEliminadosArr: string[] = [];
      try {
        if (typeof window !== 'undefined' && window.localStorage) {
          const raw = window.localStorage.getItem('barbercontrol_fiados_eliminados_v1');
          fiadosEliminadosArr = raw ? JSON.parse(raw) : [];
        }
      } catch (_) {}

      await storage.guardar({
        version: '1.0',
        fechaRespaldo: new Date().toISOString(),
        citas: citasActuales,
        servicios: serviciosActuales,
        fiados: fiadosActuales,
        fiadosEliminados: fiadosEliminadosArr,
      });
    } finally {
      setGuardandoServidor(false);
    }
  };

  // Carga inicial delegada al servicio de almacenamiento
  useEffect(() => {
    let activo = true;
    const cargarDatos = async () => {
      try {
        setCargandoServidor(true);
        const data = await storage.cargar();
        if (activo && data) {
          // No marcar hayCambiosLocales para evitar POST innecesario tras leer del servidor
          if (Array.isArray(data.citas)) setCitas(data.citas);
          if (Array.isArray(data.servicios) && data.servicios.length > 0) {
            setServicios(data.servicios);
          }
          if (Array.isArray(data.fiados)) setFiados(data.fiados);
        } else if (activo && !data) {
          console.warn('[AgendaContext] Servidor no respondió, manteniendo datos locales protegidos.');
        }
      } catch (err) {
        console.warn('[AgendaContext] Error inicializando datos:', err);
      } finally {
        if (activo) {
          setCargandoServidor(false);
          inicializado.current = true;
        }
      }
    };

    cargarDatos();
    return () => {
      activo = false;
    };
  }, [storage]);

  // Guardado automático debounced (400ms) únicamente si hay ediciones locales del usuario
  useEffect(() => {
    if (!inicializado.current || !hayCambiosLocales.current) return;

    const timer = setTimeout(() => {
      hayCambiosLocales.current = false;
      persistirDatos(citas, servicios, fiados);
    }, 400);

    return () => clearTimeout(timer);
  }, [citas, servicios, fiados]);

  // Re-sincronización automática bidireccional al volver a la app o reconectarse a internet
  useEffect(() => {
    let montado = true;
    const reSincronizar = async () => {
      if (!inicializado.current || hayCambiosLocales.current) return;
      try {
        const data = await storage.cargar();
        if (montado && data && !hayCambiosLocales.current) {
          if (Array.isArray(data.citas)) setCitas(data.citas);
          if (Array.isArray(data.fiados)) setFiados(data.fiados);
          if (Array.isArray(data.servicios) && data.servicios.length > 0) {
            setServicios(data.servicios);
          }
        }
      } catch (err) {
        console.warn('[AgendaContext] Error en re-sincronización pasiva:', err);
      }
    };

    window.addEventListener('online', reSincronizar);
    window.addEventListener('focus', reSincronizar);
    const handleVis = () => {
      if (document.visibilityState === 'visible') {
        reSincronizar();
      }
    };
    document.addEventListener('visibilitychange', handleVis);

    return () => {
      montado = false;
      window.removeEventListener('online', reSincronizar);
      window.removeEventListener('focus', reSincronizar);
      document.removeEventListener('visibilitychange', handleVis);
    };
  }, [storage]);

  const clientesFrecuentes = useMemo(() => {
    return ClienteService.derivarClientesFrecuentes(citas);
  }, [citas]);

  const getResumenCaja = (fecha = fechaSeleccionada): ResumenCaja => {
    return CajaCalculator.calcular(citas, servicios, fecha);
  };

  // --- Operaciones de Citas (ICitasOperations) ---
  const cambiarEstadoCita = (citaId: string, nuevoEstado: EstadoCita) => {
    hayCambiosLocales.current = true;
    const isoNow = new Date().toISOString();
    setCitas((prev) =>
      prev.map((c) =>
        c.id === citaId ? { ...c, estado: nuevoEstado, actualizadoEn: isoNow } : c
      )
    );
  };

  const agregarCita = (nuevaCita: Omit<Cita, 'id' | 'creadoEn'>) => {
    hayCambiosLocales.current = true;
    const isoNow = new Date().toISOString();
    const citaCreada: Cita = {
      ...nuevaCita,
      id: generarIdUnico('cita'),
      creadoEn: isoNow,
      actualizadoEn: isoNow,
    };
    setCitas((prev) => [...prev, citaCreada]);
  };

  const reprogramarCita = (citaId: string, nuevaFecha: string, nuevaHora: string) => {
    hayCambiosLocales.current = true;
    const isoNow = new Date().toISOString();
    setCitas((prev) =>
      prev.map((c) =>
        c.id === citaId
          ? { ...c, fecha: nuevaFecha, hora: nuevaHora, actualizadoEn: isoNow }
          : c
      )
    );
  };

  const eliminarCita = (citaId: string) => {
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        const raw = window.localStorage.getItem('barbercontrol_citas_eliminadas_v1');
        const arr = raw ? JSON.parse(raw) : [];
        if (!arr.includes(citaId)) {
          arr.push(citaId);
          window.localStorage.setItem('barbercontrol_citas_eliminadas_v1', JSON.stringify(arr));
        }
      }
    } catch (_) {}

    hayCambiosLocales.current = false;
    setCitas((prev) => {
      const actualizadas = prev.filter((c) => c.id !== citaId);
      persistirDatos(actualizadas, servicios, fiados);
      return actualizadas;
    });
  };

  // --- Operaciones de Servicios (IServiciosOperations) ---
  const agregarServicio = (nuevoServicio: Omit<Servicio, 'id'>) => {
    hayCambiosLocales.current = true;
    const servicioCreado: Servicio = {
      ...nuevoServicio,
      id: generarIdUnico('srv'),
    };
    setServicios((prev) => [...prev, servicioCreado]);
  };

  const actualizarServicio = (servicioActualizado: Servicio) => {
    hayCambiosLocales.current = true;
    setServicios((prev) =>
      prev.map((s) => (s.id === servicioActualizado.id ? servicioActualizado : s))
    );
  };

  const eliminarServicio = (servicioId: string) => {
    hayCambiosLocales.current = true;
    setServicios((prev) => prev.filter((s) => s.id !== servicioId));
  };

  // --- Operaciones de Fiados (IFiadosOperations) ---
  const agregarFiado = (nuevoFiado: Omit<Fiado, 'id'>) => {
    hayCambiosLocales.current = true;
    const nombreNormalizado = normalizarTexto(nuevoFiado.clienteNombre);
    const montoASumar = Number(nuevoFiado.montoRD) || 0;
    const hoy = nuevoFiado.fecha || getFechaHoyLocal();
    const isoNow = new Date().toISOString();

    setFiados((prev) => {
      const indexExistente = prev.findIndex(
        (f) => !f.saldado && normalizarTexto(f.clienteNombre) === nombreNormalizado
      );

      if (indexExistente !== -1) {
        const existente = prev[indexExistente];

        const conceptoUnificado =
          existente.concepto && nuevoFiado.concepto && existente.concepto !== nuevoFiado.concepto
            ? `${existente.concepto} + ${nuevoFiado.concepto}`
            : (existente.concepto || nuevoFiado.concepto);

        const notasUnificadas = [existente.notas, nuevoFiado.notas]
          .filter(Boolean)
          .join(' | ');

        const movsPrevios = obtenerMovimientosFiado(existente);
        const nuevoMovimientoCargo: MovimientoFiado = {
          id: generarIdUnico('cargo'),
          tipo: 'cargo',
          montoRD: montoASumar,
          concepto: nuevoFiado.concepto || 'Corte sumado',
          fecha: hoy,
          creadoEn: isoNow,
          notas: nuevoFiado.notas?.trim() || undefined,
        };

        const fiadoActualizado = normalizarFiado({
          ...existente,
          concepto: conceptoUnificado,
          notas: notasUnificadas || undefined,
          clienteTelefono: nuevoFiado.clienteTelefono || existente.clienteTelefono,
          saldado: false,
          movimientos: [...movsPrevios, nuevoMovimientoCargo],
          actualizadoEn: isoNow,
        });

        const nuevaLista = [...prev];
        nuevaLista[indexExistente] = fiadoActualizado;
        return nuevaLista;
      }

      const idFiado = generarIdUnico('fiado');
      const movimientoInicial: MovimientoFiado = {
        id: generarIdUnico('cargo-init'),
        tipo: 'cargo',
        montoRD: montoASumar,
        concepto: nuevoFiado.concepto || 'Apertura de cuenta',
        fecha: hoy,
        creadoEn: isoNow,
        notas: nuevoFiado.notas?.trim() || undefined,
      };

      const fiadoCreado = normalizarFiado({
        ...nuevoFiado,
        id: idFiado,
        fecha: hoy,
        montoRD: montoASumar,
        montoOriginalRD: nuevoFiado.montoOriginalRD ?? montoASumar,
        movimientos: [movimientoInicial],
        actualizadoEn: isoNow,
      });
      return [fiadoCreado, ...prev];
    });
  };

  const toggleSaldarFiado = (fiadoId: string) => {
    hayCambiosLocales.current = true;
    const hoy = getFechaHoyLocal();
    const isoNow = new Date().toISOString();

    setFiados((prev) =>
      prev.map((f) => {
        if (f.id !== fiadoId) return f;
        const movs = obtenerMovimientosFiado(f);

        if (!f.saldado) {
          // Cobrar cuenta completa: registrar abono de liquidación para cuadrar historial y montoRD = 0
          const totalCargos = movs
            .filter((m) => m.tipo === 'cargo')
            .reduce((sum, c) => sum + (Number(c.montoRD) || 0), 0);
          const totalAbonos = movs
            .filter((m) => m.tipo === 'abono')
            .reduce((sum, a) => sum + (Number(a.montoRD) || 0), 0);
          const saldoPendiente = Math.max(0, totalCargos - totalAbonos);

          if (saldoPendiente > 0) {
            const abonoSaldo: MovimientoFiado = {
              id: generarIdUnico('abono-saldo'),
              tipo: 'abono',
              montoRD: saldoPendiente,
              fecha: hoy,
              creadoEn: isoNow,
              notas: 'Saldado completo',
            };
            return normalizarFiado({
              ...f,
              saldado: true,
              movimientos: [...movs, abonoSaldo],
              actualizadoEn: isoNow,
            });
          }

          return normalizarFiado({
            ...f,
            saldado: true,
            movimientos: movs,
            actualizadoEn: isoNow,
          });
        }

        // Reabrir cuenta: quitar movimientos automáticos 'abono-saldo-*' usando tombstones
        const saldoIds = movs
          .filter((m) => m.tipo === 'abono' && m.id.startsWith('abono-saldo-'))
          .map((m) => m.id);
        const eliminados = Array.from(
          new Set([...(f.movimientosEliminados || []), ...saldoIds])
        );
        const movsFiltrados = movs.filter((m) => !saldoIds.includes(m.id));

        return normalizarFiado({
          ...f,
          saldado: false,
          movimientos: movsFiltrados,
          abonos: (f.abonos || []).filter((a) => !saldoIds.includes(a.id)),
          movimientosEliminados: eliminados,
          actualizadoEn: isoNow,
        });
      })
    );
  };

  const eliminarFiado = (fiadoId: string) => {
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        const raw = window.localStorage.getItem('barbercontrol_fiados_eliminados_v1');
        const arr = raw ? JSON.parse(raw) : [];
        if (!arr.includes(fiadoId)) {
          arr.push(fiadoId);
          window.localStorage.setItem('barbercontrol_fiados_eliminados_v1', JSON.stringify(arr));
        }
      }
    } catch (_) {}

    hayCambiosLocales.current = false;
    setFiados((prev) => {
      const actualizados = prev.filter((f) => f.id !== fiadoId);
      persistirDatos(citas, servicios, actualizados);
      return actualizados;
    });
  };

  const abonarFiado = (
    fiadoId: string,
    montoAbono: number,
    fechaAbono?: string,
    notas?: string
  ) => {
    if (montoAbono <= 0) return;
    hayCambiosLocales.current = true;
    const fechaActual = fechaAbono || getFechaHoyLocal();
    const isoNow = new Date().toISOString();

    setFiados((prev) =>
      prev.map((f) => {
        if (f.id !== fiadoId) return f;

        const movsPrevios = obtenerMovimientosFiado(f);
        const nuevoMovimientoAbono: MovimientoFiado = {
          id: generarIdUnico('abono'),
          tipo: 'abono',
          montoRD: montoAbono,
          fecha: fechaActual,
          creadoEn: isoNow,
          notas: notas?.trim() || undefined,
        };

        return normalizarFiado({
          ...f,
          movimientos: [...movsPrevios, nuevoMovimientoAbono],
          actualizadoEn: isoNow,
        });
      })
    );
  };

  const eliminarAbono = (fiadoId: string, abonoId: string) => {
    hayCambiosLocales.current = true;
    const isoNow = new Date().toISOString();

    setFiados((prev) =>
      prev.map((f) => {
        if (f.id !== fiadoId) return f;

        const movsActuales = obtenerMovimientosFiado(f);
        const existe = movsActuales.some((m) => m.id === abonoId && m.tipo === 'abono');
        if (!existe) return f;

        const eliminados = Array.from(
          new Set([...(f.movimientosEliminados || []), abonoId])
        );
        const movsFiltrados = movsActuales.filter((m) => m.id !== abonoId);
        const abonosFiltrados = (f.abonos || []).filter((a) => a.id !== abonoId);

        return normalizarFiado({
          ...f,
          saldado: false,
          abonos: abonosFiltrados,
          movimientos: movsFiltrados,
          movimientosEliminados: eliminados,
          actualizadoEn: isoNow,
        });
      })
    );
  };

  // --- Respaldos manuales ---
  const exportarRespaldoJSON = () => {
    const datosRespaldo = {
      version: '1.0',
      fechaRespaldo: new Date().toISOString(),
      citas,
      servicios,
      fiados,
    };
    const jsonString = `data:text/json;charset=utf-8,${encodeURIComponent(
      JSON.stringify(datosRespaldo, null, 2)
    )}`;
    const downloadAnchor = document.createElement('a');
    downloadAnchor.setAttribute('href', jsonString);
    downloadAnchor.setAttribute('download', `respaldo-barberia-${getFechaHoyLocal()}.json`);
    document.body.appendChild(downloadAnchor);
    downloadAnchor.click();
    downloadAnchor.remove();
  };

  const importarRespaldoJSON = (contenidoJSON: string): boolean => {
    try {
      const data = JSON.parse(contenidoJSON);
      if (Array.isArray(data.citas) && Array.isArray(data.servicios)) {
        const fiadosNorm = Array.isArray(data.fiados)
          ? data.fiados.map((f: Fiado) => normalizarFiado(f))
          : [];
        hayCambiosLocales.current = false;
        setCitas(data.citas);
        setServicios(data.servicios);
        setFiados(fiadosNorm);
        persistirDatos(data.citas, data.servicios, fiadosNorm);
        return true;
      }
      return false;
    } catch {
      return false;
    }
  };

  return (
    <AgendaContext.Provider
      value={{
        citas,
        servicios,
        fiados,
        clientesFrecuentes,
        vistaActiva,
        fechaSeleccionada,
        cargandoServidor,
        guardandoServidor,
        setVistaActiva,
        setFechaSeleccionada,
        cambiarEstadoCita,
        agregarCita,
        reprogramarCita,
        eliminarCita,
        agregarServicio,
        actualizarServicio,
        eliminarServicio,
        agregarFiado,
        toggleSaldarFiado,
        eliminarFiado,
        abonarFiado,
        eliminarAbono,
        exportarRespaldoJSON,
        importarRespaldoJSON,
        getResumenCaja,
      }}
    >
      {children}
    </AgendaContext.Provider>
  );
};

export const useAgenda = (): AgendaContextType => {
  const context = useContext(AgendaContext);
  if (!context) {
    throw new Error('useAgenda debe usarse dentro de un AgendaProvider');
  }
  return context;
};
