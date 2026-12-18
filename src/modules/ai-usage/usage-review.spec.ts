import { reviewLegacy } from './usage-review.service';
import { ModelsConfigService } from './models-config.service';
import type { FirebaseService } from '../firebase/firebase.service';

import { UsageService } from './usage.service';
import { supportedClaude } from '../../config/anthropic.config';
const base = {
  userId: 'demo',
  scope: 'user',
  mes: '2026-12',
  provider: 'anthropic' as const,
  model: 'claude-haiku-4-5',
  inputTokens: 1000,
  outputTokens: 100,
  totalTokens: 1100,
  estimatedCostUsd: 0.0045,
  feature: 'receipt_ocr',
};
const service = (data?: object) =>
  ({
    getFirestore: () => ({
      doc: () => ({
        get: async () => ({ data: () => data }),
        collection: () => ({
          orderBy: () => ({
            limit: () => ({ get: async () => ({ docs: [] }) }),
          }),
        }),
      }),
    }),
  }) as unknown as FirebaseService;
describe('Auditoría de consumo IA', () => {
  it('recalcula una vez y conserva el original', () => {
    const r = reviewLegacy([
      { id: 'antes', data: base },
      { id: 'después', data: { ...base, priceVersion: 2 } },
    ]);
    expect(r.rows[0]).toMatchObject({
      key: 'demo_2026-12',
      inputTokens: 1000,
      outputTokens: 100,
      delta: -0.003,
      costUsd: 0.0015,
      calls: 1,
    });
    expect(r.byEvent).toEqual({ antes: 0.0015 });
    expect(base.estimatedCostUsd).toBe(0.0045);
  });
  it('mantiene el importe sin tarifa y separa la app', () => {
    const r = reviewLegacy([
      {
        id: 'prueba',
        data: { ...base, model: 'sin-referencia', scope: 'app' },
      },
    ]);
    expect(r.rows[0]).toMatchObject({
      key: '2026-12',
      unpricedCalls: 1,
      delta: 0,
    });
  });
  it('sustituye el identificador retirado y conserva el vigente', () => {
    expect(supportedClaude('claude-sonnet-4-20250514')).toBe(
      'claude-sonnet-4-6',
    );
    expect(supportedClaude('claude-haiku-4-5')).toBe('claude-haiku-4-5');
  });
  it('separa los dos servicios y atribuye la consulta de métricas al chat', async () => {
    const { groups } = await new ModelsConfigService(
      service(),
    ).getModelConfig();
    expect(groups.filter((g) => g.channel === 'whatsapp')).toHaveLength(4);
    expect(
      groups.find((g) => g.features.includes('whatsapp_voice_transcription'))
        ?.modelo,
    ).toBe('gpt-transcribe');
    expect(groups.find((g) => g.features.includes('metrics_ask'))?.key).toBe(
      'chat',
    );
  });
  it('resuelve solo opciones compatibles y muestra la alternativa', async () => {
    const r = await new ModelsConfigService(
      service({
        version: 4,
        choices: { wa_helper: 'claude-haiku-4-5', image: 'gpt-image-1' },
      }),
    ).getModelConfig();
    expect(r.version).toBe(4);
    expect(r.groups.find((g) => g.key === 'wa_helper')).toMatchObject({
      modelo: 'claude-haiku-4-5',
      backup: 'claude-haiku-5-5',
    });
    expect(r.groups.find((g) => g.key === 'image')?.modelo).toBe(
      'gpt-image-2.6-flare',
    );
  });
  it('guarda el historial y el cambio en una transacción y rechaza conflictos', async () => {
    const tx = {
      get: async () => ({
        data: () => ({ version: 2, choices: { vision: 'claude-haiku-4-5' } }),
      }),
      set: jest.fn(),
      create: jest.fn(),
    };
    const db = {
      doc: () => ({ collection: () => ({ doc: (id: string) => id }) }),
      runTransaction: async (fn: (t: typeof tx) => Promise<void>) => fn(tx),
    };
    const s = new ModelsConfigService({
      getFirestore: () => db,
    } as unknown as FirebaseService);
    jest
      .spyOn(s, 'getModelConfig')
      .mockResolvedValue(
        await new ModelsConfigService(service()).getModelConfig(),
      );
    const dto = { version: 2, key: 'chat', model: 'claude-sonnet-4-6' };
    await expect(s.update({ ...dto, key: 'image' }, 'uid')).rejects.toThrow(
      'incompatible',
    );
    await expect(s.update({ ...dto, version: 1 }, 'uid')).rejects.toThrow(
      'administrador',
    );
    await s.update(dto, 'uid');
    expect(tx.create).toHaveBeenCalledWith(
      '3',
      expect.objectContaining({
        updatedBy: 'uid',
        from: 'claude-sonnet-5-5',
        to: dto.model,
      }),
    );
    expect(tx.set).toHaveBeenCalledTimes(1);
    expect(tx.set.mock.calls[0][1].choices).toEqual({
      vision: 'claude-haiku-4-5',
      chat: dto.model,
    });
  });
  it('confirma juntos evento, modelo y resumen del usuario', async () => {
    const batch = {
      create: jest.fn<void, [string, unknown]>(),
      set: jest.fn<void, [string, { byModel: Record<string, unknown> }]>(),
      commit: jest.fn().mockResolvedValue(undefined),
    };
    const f = {
      getFirestore: () => ({
        batch: () => batch,
        collection: (col: string) => ({ doc: (id: string) => col + '/' + id }),
      }),
    } as unknown as FirebaseService;
    await new UsageService(f).record({ ...base, scope: 'user' });
    expect(batch.create.mock.calls[0][1]).toMatchObject({
      totalTokens: 1100,
      estimatedCostUsd: 0.0015,
      priceVersion: 2,
    });
    expect(batch.set.mock.calls[0][0]).toContain('aiUsageMonthly/demo_');
    expect(
      batch.set.mock.calls[0][1].byModel['claude-haiku-4-5'],
    ).toBeDefined();
    expect(batch.commit).toHaveBeenCalledTimes(1);
  });
});
