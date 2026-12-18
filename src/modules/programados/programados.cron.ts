import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Timestamp } from 'firebase-admin/firestore';
import { FirebaseService } from '../firebase/firebase.service';
import { ProgramadosService } from './programados.service';
import { TransferenciasProgramadasService } from './transferencias-programadas.service';
import { calcularProximaEjecucion } from './utils/calcular-proxima';
import type {
  EjecucionDocument,
  GastoProgramadoDocument,
  TransferenciaProgramadaDocument,
} from './interfaces/programado.interface';
import type { AccountDocument } from '../accounts/interfaces/account.interface';
import { NotificacionesService } from '../notificaciones/notificaciones.service';
import type { TipoNotificacion } from '../notificaciones/interfaces/notificacion.interface';
import { FxService } from './utils/fx.service';

type Plantilla = GastoProgramadoDocument | TransferenciaProgramadaDocument;
type Tipo = 'gasto' | 'transferencia';
type Item = { id: string; data: Plantilla; tipo: Tipo };
type Resultado = {
  estado:
    | 'exitosa'
    | 'omitida'
    | 'saldo_insuficiente'
    | 'reintento'
    | 'pausada';
  aviso?: { tipo: TipoNotificacion; mensaje: string };
};
export type Resumen = Record<Resultado['estado'] | 'errores', number>;

const LIMITE = 200;
const MAX_FX = 3;
const PENDIENTE_ANTIGUO = 15 * 60 * 1000;
const centimos = (valor: number) => Math.round(valor * 100);
const valida = (
  cuenta: AccountDocument | undefined,
  usuario: string,
  moneda: string,
) =>
  cuenta &&
  cuenta.userId === usuario &&
  cuenta.status === 'active' &&
  cuenta.currency === moneda;
const esTransferencia = (
  data: Plantilla,
): data is TransferenciaProgramadaDocument => 'cuentaDestinoId' in data;

@Injectable()
export class ProgramadosCron {
  private readonly logger = new Logger(ProgramadosCron.name);

  constructor(
    private readonly firebaseService: FirebaseService,
    private readonly programadosService: ProgramadosService,
    private readonly transferenciasService: TransferenciasProgramadasService,
    private readonly notificacionesService: NotificacionesService,
    private readonly fxService: FxService,
  ) {}

  // Producción recibe solo el disparador externo. El temporizador local es optativo.
  @Cron(CronExpression.EVERY_30_MINUTES, {
    disabled:
      process.env.VERCEL === '1' ||
      process.env.PROGRAMADOS_CRON_LOCAL !== 'true',
  })
  async procesarPendientes(): Promise<Resumen> {
    const ahora = new Date();
    const resumen: Resumen = {
      exitosa: 0,
      omitida: 0,
      saldo_insuficiente: 0,
      reintento: 0,
      pausada: 0,
      errores: 0,
    };
    const cola: Item[] = [];
    for (const tipo of ['gasto', 'transferencia'] as const) {
      try {
        const service =
          tipo === 'gasto'
            ? this.programadosService
            : this.transferenciasService;
        for (const item of await service.findPendientes(ahora, LIMITE))
          cola.push({ ...item, tipo });
      } catch {
        resumen.errores++;
        this.logger.error('No se pudieron consultar los pendientes de ' + tipo);
      }
    }

    // Una consulta de cotización por par y ciclo, incluso cuando el proveedor falla.
    const tasas = new Map<string, Promise<number | null>>();
    const procesar = async () => {
      while (cola.length) {
        const item = cola.shift();
        if (!item) break;
        try {
          const result = await this.ejecutar(item, ahora, tasas);
          resumen[result.estado]++;
        } catch (error) {
          // Una transacción abortada no deja un bloqueo. El siguiente ciclo puede repetirla.
          resumen.errores++;
          this.logger.error(
            'Error en ' +
              item.tipo +
              ' programado: ' +
              (error instanceof Error ? error.name : 'desconocido'),
          );
        }
      }
    };
    await Promise.all(Array.from({ length: 4 }, procesar));
    const fin = Timestamp.now();
    await this.firebaseService
      .getFirestore()
      .collection('programadosControl')
      .doc('ultimoCiclo')
      .set({ inicio: Timestamp.fromDate(ahora), fin, ...resumen });
    this.logger.log('Programados ' + JSON.stringify(resumen));
    return resumen;
  }

  private async ejecutar(
    { id, data, tipo }: Item,
    ahora: Date,
    tasas: Map<string, Promise<number | null>>,
  ): Promise<Resultado> {
    const db = this.firebaseService.getFirestore();
    const transferencia = tipo === 'transferencia';
    const ref = db
      .collection(
        transferencia ? 'transferenciasProgramadas' : 'gastosProgramados',
      )
      .doc(id);
    const fecha = data.proximaEjecucion.toDate();
    const lockId = id + '_' + fecha.toISOString();
    const registro = db.collection('ejecucionesProgramadas').doc(lockId);
    const movimiento = db
      .collection(transferencia ? 'transfers' : 'expenses')
      .doc();

    let cotizacion: number | null = null;
    if (
      esTransferencia(data) &&
      data.usarTasaActual &&
      data.monedaDestino &&
      data.moneda !== data.monedaDestino
    ) {
      const par = data.moneda + '/' + data.monedaDestino;
      let consulta = tasas.get(par);
      if (!consulta) {
        consulta = this.fxService
          .getRate(data.moneda, data.monedaDestino)
          .catch(() => null);
        tasas.set(par, consulta);
      }
      cotizacion = await consulta;
    }

    // El historial, el movimiento, los saldos y el próximo vencimiento se confirman
    // juntos. Si hay una edición concurrente, volver a leer en el próximo ciclo.
    const result = await db.runTransaction<Resultado>(async (tx) => {
      const [actual, anterior] = await Promise.all([
        tx.get(ref),
        tx.get(registro),
      ]);
      const p = actual.data() as Plantilla | undefined;
      if (
        !p?.activo ||
        p.userId !== data.userId ||
        !p.proximaEjecucion.isEqual(data.proximaEjecucion) ||
        !p.updatedAt.isEqual(data.updatedAt) ||
        fecha > ahora
      )
        return { estado: 'omitida' };
      const previo = anterior.data() as
        | (EjecucionDocument & { intentos?: number })
        | undefined;
      if (previo) {
        if (
          previo.gastoCreadoId ||
          previo.transferCreadoId ||
          !['fallida', 'pending'].includes(previo.estado)
        )
          return { estado: 'omitida' };
        if (
          previo.estado === 'pending' &&
          previo.fechaEjecutada &&
          ahora.getTime() - previo.fechaEjecutada.toMillis() < PENDIENTE_ANTIGUO
        ) {
          return { estado: 'omitida' };
        }
      }
      const sello = Timestamp.now();
      const intentos = (previo?.intentos ?? 0) + 1;
      const historial = {
        programadaId: id,
        userId: p.userId,
        tipo,
        fechaProgramada: p.proximaEjecucion,
        fechaEjecutada: sello,
        intentos,
      };
      const pausar = (
        mensaje: string,
        motivo: TipoNotificacion = 'ejecucion_fallida',
      ): Resultado => {
        tx.set(registro, {
          ...historial,
          estado: 'fallida',
          errorMensaje: mensaje,
        });
        tx.update(ref, { activo: false, updatedAt: sello });
        return {
          estado: 'pausada',
          aviso: { tipo: motivo, mensaje: 'Programación pausada. ' + mensaje },
        };
      };
      if (
        transferencia !== esTransferencia(p) ||
        !p.cuentaOrigenId ||
        !Number.isSafeInteger(centimos(p.monto)) ||
        centimos(p.monto) <= 0
      ) {
        return pausar('Revisa el importe y la cuenta de origen.');
      }
      if (
        esTransferencia(p) &&
        (!p.cuentaDestinoId || p.cuentaDestinoId === p.cuentaOrigenId)
      ) {
        return pausar('Selecciona dos cuentas diferentes.');
      }

      const origen = db.collection('accounts').doc(p.cuentaOrigenId);
      const destino = esTransferencia(p)
        ? db.collection('accounts').doc(p.cuentaDestinoId)
        : null;
      const [a, b] = await Promise.all([
        tx.get(origen),
        destino ? tx.get(destino) : undefined,
      ]);
      const de = a.data() as AccountDocument | undefined;
      const aCuenta = b?.data() as AccountDocument | undefined;
      if (!de || !valida(de, p.userId, p.moneda))
        return pausar('Verifica la cuenta de origen y su moneda.');
      const campo =
        !esTransferencia(p) && p.metodoPago === 'efectivo'
          ? 'cashBalance'
          : 'bankBalance';
      const saldo = centimos(de[campo]);
      if (!Number.isSafeInteger(saldo))
        return pausar('Revisa el saldo de origen.');
      let cambio = 1;
      if (esTransferencia(p)) {
        const monedaDestino = p.monedaDestino ?? p.moneda;
        if (
          !aCuenta ||
          !valida(aCuenta, p.userId, monedaDestino) ||
          !Number.isSafeInteger(centimos(aCuenta.bankBalance))
        ) {
          return pausar(
            'Verifica la cuenta de destino y su moneda.',
            'cuenta_destino_eliminada',
          );
        }
        if (p.moneda !== monedaDestino) {
          const tasa = p.usarTasaActual ? cotizacion : p.exchangeRate;
          if (!tasa || !Number.isFinite(tasa) || tasa <= 0) {
            const mensaje =
              'No se obtuvo una cotización válida para ' +
              p.moneda +
              '/' +
              monedaDestino +
              '.';
            if (!p.usarTasaActual || intentos >= MAX_FX)
              return pausar(mensaje, 'fx_api_error');
            tx.set(registro, {
              ...historial,
              estado: 'fallida',
              errorMensaje: mensaje,
            });
            // Invalida el lote de cualquier otro proceso que leyó la misma versión.
            tx.update(ref, { updatedAt: sello });
            return {
              estado: 'reintento',
              aviso:
                intentos === 1
                  ? {
                      tipo: 'fx_api_error',
                      mensaje:
                        mensaje + ' Se volverá a intentar automáticamente.',
                    }
                  : undefined,
            };
          }
          cambio = tasa;
        }
      }

      let proxima: Date | null;
      try {
        proxima = calcularProximaEjecucion({
          frecuencia: p.frecuencia,
          hora: p.hora,
          zonaHoraria: p.zonaHoraria,
          fechaInicio: p.fechaInicio.toDate(),
          fechaFin: p.fechaFin?.toDate(),
          ultimaEjecucion: fecha,
          diaEjecucion: p.diaEjecucion,
          ultimoDiaDelMes: p.ultimoDiaDelMes,
          intervaloDias: p.intervaloDias,
          fechaUnica: p.fechaUnica?.toDate(),
          ahora,
        });
      } catch {
        return pausar('Revisa el calendario y la zona horaria.');
      }
      if (
        proxima &&
        (!Number.isFinite(proxima.getTime()) || proxima <= fecha)
      ) {
        return pausar('Revisa la próxima fecha de ejecución.');
      }
      const avance = proxima
        ? { proximaEjecucion: Timestamp.fromDate(proxima) }
        : { activo: false };
      const monto = centimos(p.monto);
      if (saldo < monto) {
        const mensaje =
          'Saldo insuficiente para ' +
          (p.descripcion || 'la transferencia programada') +
          '.';
        tx.set(registro, {
          ...historial,
          estado: 'saldo_insuficiente',
          errorMensaje: mensaje,
        });
        tx.update(ref, { ...avance, updatedAt: sello });
        return {
          estado: 'saldo_insuficiente',
          aviso: { tipo: 'saldo_insuficiente', mensaje },
        };
      }

      const comunes = {
        userId: p.userId,
        programadaId: id,
        createdAt: sello,
        updatedAt: sello,
      };
      if (esTransferencia(p)) {
        const abono = Math.round(monto * cambio);
        if (
          !destino ||
          !aCuenta ||
          abono <= 0 ||
          !Number.isSafeInteger(centimos(aCuenta.bankBalance) + abono)
        ) {
          return pausar('El importe convertido no es válido.');
        }
        tx.create(movimiento, {
          ...comunes,
          fromAccountId: p.cuentaOrigenId,
          toAccountId: p.cuentaDestinoId,
          fromCurrency: de.currency,
          toCurrency: aCuenta.currency,
          amount: monto / 100,
          amountConverted: abono / 100,
          exchangeRate: cambio,
          date: p.proximaEjecucion,
          ...(p.descripcion ? { description: p.descripcion } : {}),
        });
        tx.update(destino, {
          bankBalance: (centimos(aCuenta.bankBalance) + abono) / 100,
          updatedAt: sello,
        });
      } else {
        tx.create(movimiento, {
          ...comunes,
          accountId: p.cuentaOrigenId,
          categoria: p.categoria,
          descripcion: p.descripcion,
          metodoPago: p.metodoPago,
          moneda: p.moneda,
          monto: monto / 100,
          fecha: p.proximaEjecucion,
          ...(p.subcategoria ? { subcategoria: p.subcategoria } : {}),
          ...(p.tags?.length ? { tags: p.tags } : {}),
        });
      }
      tx.update(origen, { [campo]: (saldo - monto) / 100, updatedAt: sello });
      tx.update(ref, {
        ...avance,
        ultimaEjecucion: p.proximaEjecucion,
        totalEjecuciones: (p.totalEjecuciones ?? 0) + 1,
        updatedAt: sello,
      });
      tx.set(registro, {
        ...historial,
        estado: 'exitosa',
        [transferencia ? 'transferCreadoId' : 'gastoCreadoId']: movimiento.id,
      });
      return { estado: 'exitosa' };
    });

    // Un fallo en la notificación nunca convierte un movimiento confirmado en fallido.
    if (result.aviso) {
      const aviso = await this.notificacionesService.crear({
        ...result.aviso,
        userId: data.userId,
        programadaId: id,
        programadaTipo: tipo,
        fechaEjecucionId: lockId,
        metadata: { moneda: data.moneda, monto: data.monto },
      });
      if (!aviso)
        this.logger.warn('No se pudo entregar el aviso de programación');
    }
    return result;
  }
}
