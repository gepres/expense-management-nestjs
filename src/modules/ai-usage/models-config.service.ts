import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { modelFor, transcribeModel, type ModelEnv } from '@gastos/expense-ai';

/** Grupo de features de IA con el modelo REAL que resuelve la config/env. */
export interface ModelGroup {
  /** Clave estable del grupo. */
  key: string;
  /** Etiqueta legible. */
  grupo: string;
  /** Modelo realmente en uso (resuelto desde env/config del backend). */
  modelo: string;
  provider: 'anthropic' | 'openai';
  /** Variable de entorno que lo controla. */
  env: string;
  /** Features (labels de consumo) que usan este grupo. */
  features: string[];
}

export interface ModelConfigResponse {
  groups: ModelGroup[];
  nota: string;
}

/**
 * Reporta la configuración de modelos de IA REAL (resuelta desde env/config),
 * para que el panel admin muestre data viva en vez de una lista estática.
 *
 * Los tiers `vision`/`primary`/`helper`/`transcribe` se resuelven con las
 * mismas variables que usa el bot de WhatsApp (functions) vía el paquete
 * compartido `@gastos/expense-ai`. Aquí se reportan las del BACKEND; si ambos
 * despliegues están homologados (diseño del paquete), coinciden.
 */
@Injectable()
export class ModelsConfigService {
  constructor(private readonly config: ConfigService) {}

  private env(): ModelEnv {
    return {
      ANTHROPIC_MODEL_PRIMARY: process.env.ANTHROPIC_MODEL_PRIMARY,
      ANTHROPIC_MODEL_HELPER: process.env.ANTHROPIC_MODEL_HELPER,
      ANTHROPIC_MODEL_VISION: process.env.ANTHROPIC_MODEL_VISION,
      OPENAI_MODEL_TRANSCRIBE: process.env.OPENAI_MODEL_TRANSCRIBE,
    };
  }

  getModelConfig(): ModelConfigResponse {
    const env = this.env();
    const chat =
      this.config.get<string>('anthropic.model') || 'claude-sonnet-4-6';
    const analytics =
      this.config.get<string>('anthropic.analyticsModel') || chat;
    const imageModel =
      this.config.get<string>('openai.imageModel') || 'gpt-image-1';

    const groups: ModelGroup[] = [
      {
        key: 'vision',
        grupo: 'OCR / visión (comprobantes)',
        modelo: modelFor('vision', env),
        provider: 'anthropic',
        env: 'ANTHROPIC_MODEL_VISION',
        features: ['whatsapp_receipt_ocr', 'receipt_ocr', 'shared-receipt-scan'],
      },
      {
        key: 'primary',
        grupo: 'Parse texto / voz',
        modelo: modelFor('primary', env),
        provider: 'anthropic',
        env: 'ANTHROPIC_MODEL_PRIMARY',
        features: ['whatsapp_expense_parse', 'voice_expense'],
      },
      {
        key: 'helper',
        grupo: 'Helpers (clasificación)',
        modelo: modelFor('helper', env),
        provider: 'anthropic',
        env: 'ANTHROPIC_MODEL_HELPER',
        features: [
          'category_classify',
          'whatsapp_date_parse',
          'whatsapp_category_classify',
          'whatsapp_payment_disambiguation',
        ],
      },
      {
        key: 'chat',
        grupo: 'Chat asistente',
        modelo: chat,
        provider: 'anthropic',
        env: 'ANTHROPIC_MODEL',
        features: ['assistant_chat'],
      },
      {
        key: 'analytics',
        grupo: 'Métricas (PRO)',
        modelo: analytics,
        provider: 'anthropic',
        env: 'ANTHROPIC_ANALYTICS_MODEL',
        features: ['metrics_insights', 'metrics_ask', 'metrics_roast'],
      },
      {
        key: 'transcribe',
        grupo: 'Audio (transcripción)',
        modelo: transcribeModel(env),
        provider: 'openai',
        env: 'OPENAI_MODEL_TRANSCRIBE',
        features: ['whatsapp_audio_transcribe', 'voice_transcribe'],
      },
      {
        key: 'image',
        grupo: 'Imagen (roast)',
        modelo: imageModel,
        provider: 'openai',
        env: 'OPENAI_IMAGE_MODEL',
        features: ['metrics_image'],
      },
    ];

    return {
      groups,
      nota: 'Modelos resueltos desde las variables de entorno del backend. El bot de WhatsApp usa las mismas variables en su propio despliegue; verifica que estén homologadas.',
    };
  }
}
