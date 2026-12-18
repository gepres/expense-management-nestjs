import {
  priceUsage,
  runModel,
  routingDoc,
  type RouteKey,
} from '@gastos/expense-ai';
import { Injectable, Logger } from '@nestjs/common';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { FirebaseService } from '../firebase/firebase.service';
import { RecordUsageParams } from './interfaces/ai-usage.interface';

/**
 * Registro de consumo IA (Fase 1).
 *
 * Escribe SIEMPRE de forma best-effort: si falla, lo loguea y NO propaga
 * el error (jamás debe romper la operación IA del usuario).
 *
 * Modelo de datos (todo top-level → write bloqueado al cliente por rules):
 *  - `aiUsageEvents/{id}`              → 1 evento por llamada (auditoría).
 *  - `aiUsageMonthly/{uid}_{YYYY-MM}`  → rollup incremental del usuario.
 *  - `aiUsageAppMonthly/{YYYY-MM}`     → rollup incremental del aplicativo.
 *
 * Solo el backend (Admin SDK) escribe estas colecciones.
 */
@Injectable()
export class UsageService {
  private readonly logger = new Logger(UsageService.name);

  constructor(private readonly firebase: FirebaseService) {}

  async run<T>(key: RouteKey, request: (model: string) => Promise<T>) {
    return runModel(
      key,
      async () => {
        try {
          return (
            await this.firebase.getFirestore().doc(routingDoc).get()
          ).data();
        } catch {
          this.logger.warn(
            'Configuración IA no disponible. Usando catálogo predeterminado.',
          );
          return undefined;
        }
      },
      request,
    );
  }
  private monthKey(d: Date = new Date()): string {
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  }

  /** Best-effort. Nunca lanza. */
  async record(p: RecordUsageParams): Promise<void> {
    try {
      const db = this.firebase.getFirestore();
      const now = Timestamp.now();
      const mes = this.monthKey(now.toDate());
      const totalTokens = (p.inputTokens ?? 0) + (p.outputTokens ?? 0);
      const { cost: estimatedCostUsd, basis } = priceUsage(p, process.env);
      const nonQuotaTokens =
        p.provider === 'openai'
          ? totalTokens
          : (p.cachedTokens ?? 0) + (p.cacheWriteTokens ?? 0);
      const scope = p.scope === 'user' && p.userId ? 'user' : 'app';

      const event = {
        userId: p.userId ?? null,
        scope,
        priceVersion: 2,
        routing: p.routing ?? null,
        priceBasis: basis,
        cachedTokens: p.cachedTokens ?? 0,
        cacheWriteTokens: p.cacheWriteTokens ?? 0,
        cacheWriteHourTokens: p.cacheWriteHourTokens ?? 0,
        audioInputTokens: p.audioInputTokens ?? null,
        imageInputTokens: p.imageInputTokens ?? null,
        estimatedUnits: p.estimatedUnits ?? false,
        feature: p.feature,
        provider: p.provider,
        model: p.model,
        inputTokens: p.inputTokens ?? 0,
        outputTokens: p.outputTokens ?? 0,
        totalTokens,
        units: p.units ?? null,
        unitType: p.unitType ?? null,
        estimatedCostUsd,
        status: p.status ?? 'ok',
        repo: 'backend' as const,
        mes,
        meta: p.meta ?? null,
        createdAt: now,
      };

      const inc = (n: number) => FieldValue.increment(n);
      const rollup = {
        mes,
        totalTokens: inc(totalTokens),
        nonQuotaTokens: inc(nonQuotaTokens),
        unpricedCalls: inc(basis === 'unknown' ? 1 : 0),
        approximateCalls: inc(
          basis === 'estimated_seconds' || basis === 'image' ? 1 : 0,
        ),
        byModel: {
          [p.model]: {
            tokens: inc(totalTokens),
            costUsd: inc(estimatedCostUsd),
            calls: inc(1),
          },
        },
        inputTokens: inc(p.inputTokens ?? 0),
        outputTokens: inc(p.outputTokens ?? 0),
        estimatedCostUsd: inc(estimatedCostUsd),
        calls: inc(1),
        byFeature: {
          [p.feature]: {
            ...(p.routing
              ? {
                  latencyMs: inc(p.routing.latencyMs),
                  timedCalls: inc(1),
                  backupCalls: inc(p.routing.backupUsed ? 1 : 0),
                }
              : {}),
            tokens: inc(totalTokens),
            calls: inc(1),
            costUsd: inc(estimatedCostUsd),
          },
        },
        byProvider: {
          [p.provider]: {
            tokens: inc(totalTokens),
            calls: inc(1),
            costUsd: inc(estimatedCostUsd),
          },
        },
        updatedAt: now,
      };

      // En el mes de transición, separar las nuevas llamadas de la serie histórica.
      const monthly =
        mes === '2026-12' ? { ...rollup, usageV2: rollup } : rollup;
      const batch = db.batch();
      batch.create(db.collection('aiUsageEvents').doc(), event);
      if (scope === 'user' && p.userId) {
        batch.set(
          db.collection('aiUsageMonthly').doc(p.userId + '_' + mes),
          { userId: p.userId, scope, ...monthly },
          { merge: true },
        );
      } else {
        batch.set(db.collection('aiUsageAppMonthly').doc(mes), monthly, {
          merge: true,
        });
      }

      await batch.commit();
    } catch (err) {
      this.logger.error(
        'No se pudo registrar el consumo IA (ignorado, best-effort)',
        err as Error,
      );
    }
  }
}
