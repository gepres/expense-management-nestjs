import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { priceUsage, usd, type UsageMeasure } from '@gastos/expense-ai';
import { FirebaseService } from '../firebase/firebase.service';

interface OldEvent extends UsageMeasure {
  mes: string;
  scope: string;
  userId?: string | null;
  feature: string;
  totalTokens: number;
  estimatedCostUsd: number;
  priceVersion?: number;
}
type LegacyRow = {
  key: string;
  feature: string;
  model: string;
  provider: string;
  tokens: number;
  inputTokens: number;
  outputTokens: number;
  calls: number;
  costUsd: number;
  delta: number;
  approximateCalls: number;
  unpricedCalls: number;
};
export function reviewLegacy(items: { id: string; data: OldEvent }[]) {
  const grouped = new Map<string, LegacyRow>();
  const byEvent: Record<string, number> = {};
  for (const { id, data: p } of items) {
    if ((p.priceVersion ?? 1) >= 2) continue;
    const key = p.scope === 'user' && p.userId ? p.userId + '_' + p.mes : p.mes;
    const k = JSON.stringify([key, p.feature, p.model, p.provider]);
    const line = grouped.get(k) ?? {
      key,
      feature: p.feature,
      model: p.model,
      provider: p.provider,
      tokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      calls: 0,
      costUsd: 0,
      delta: 0,
      approximateCalls: 0,
      unpricedCalls: 0,
    };
    const r = priceUsage({
      ...p,
      estimatedUnits: p.unitType === 'audio_seconds',
    });
    const cost = r.basis === 'unknown' ? p.estimatedCostUsd : r.cost;
    if (r.basis === 'unknown') line.unpricedCalls++;
    if (r.basis === 'image' || r.basis === 'estimated_seconds')
      line.approximateCalls++;
    const delta = usd(cost - p.estimatedCostUsd);
    line.costUsd = usd(line.costUsd + cost);
    line.delta = usd(line.delta + delta);
    line.calls++;
    line.tokens += p.totalTokens;
    line.inputTokens += p.inputTokens ?? 0;
    line.outputTokens += p.outputTokens ?? 0;
    if (delta !== 0) byEvent[id] = cost;
    grouped.set(k, line);
  }
  return { rows: Array.from(grouped.values()), byEvent };
}

// Proyección de solo lectura de la serie anterior al cambio de tarifa. La
// versión 2 ya guarda los valores por modelo y nunca se vuelve a valorar.
@Injectable()
export class UsageReviewService {
  constructor(private readonly firebase: FirebaseService) {}
  private cache?: { expires: number; value: ReturnType<typeof reviewLegacy> };
  async getReview() {
    if (this.cache && Date.now() < this.cache.expires) return this.cache.value;
    const source = this.firebase.getFirestore().collection('aiUsageEvents');
    const snap = await source
      .where('createdAt', '<', new Date('2026-12-17T00:00:00Z'))
      .select(
        'mes',
        'scope',
        'feature',
        'userId',
        'provider',
        'model',
        'totalTokens',
        'inputTokens',
        'outputTokens',
        'estimatedCostUsd',
        'units',
        'unitType',
        'priceVersion',
      )
      .limit(5001)
      .get();
    if (snap.size > 5000)
      throw new ServiceUnavailableException(
        'El historial necesita paginación antes de recalcular.',
      );
    const value = reviewLegacy(
      snap.docs.map((d) => ({ id: d.id, data: d.data() as OldEvent })),
    );
    this.cache = { value, expires: Date.now() + 15 * 60 * 1000 };
    return value;
  }
}
