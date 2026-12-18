import { VoiceService } from './voice.service';
import type { AnthropicService } from '../anthropic/anthropic.service';
import type { QuotaService } from '../ai-usage/quota.service';
import type { InferenceService } from '../inference/inference.service';
import type { OpenAiTranscriptionService } from '../openai/openai-transcription.service';
describe('Dictado y gasto personal', () => {
  it('conserva la hora y la escala de confianza al clasificar', async () => {
    const provider = {
      extractExpenseFromText: async () => ({
        monto: 35.9,
        confianza: 90,
        fecha: '2026-11-03',
        hora: '20:14:00',
        categoria: 'alimentacion',
        descripcion: 'comida',
        metodoPago: 'yape',
      }),
    };
    const s = new VoiceService(
      provider as unknown as AnthropicService,
      { assertWithinQuota: jest.fn() } as unknown as QuotaService,
      {
        classify: async () => ({ categoria: 'alimentacion' }),
        resolvePaymentMethod: async () => ({ metodoPago: 'yape' }),
      } as unknown as InferenceService,
      {} as OpenAiTranscriptionService,
    );
    expect(await s.extractExpenseData('comida', 'user')).toMatchObject({
      monto: 35.9,
      fecha: '2026-11-03',
      hora: '20:14:00',
      confidenceScale: 100,
      confidence: 90,
    });
  });
});
