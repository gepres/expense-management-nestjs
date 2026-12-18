import { audioUsage } from '@gastos/expense-ai';
import { Injectable, Logger, BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import OpenAI, { toFile } from 'openai';
import { transcriptionOptions } from '@gastos/expense-ai';
import { UsageService } from '../ai-usage/usage.service';
import { UsageContext } from '../ai-usage/interfaces/ai-usage.interface';

/**
 * Transcripción con las mismas opciones y respaldo del bot.
 * Es OPCIONAL: sin `OPENAI_API_KEY`, `enabled` es false (el controller
 * responde un error claro y el frontend cae a entrada manual).
 */
@Injectable()
export class OpenAiTranscriptionService {
  private readonly logger = new Logger(OpenAiTranscriptionService.name);
  private readonly client: OpenAI | null;

  constructor(
    private readonly configService: ConfigService,
    private readonly usageService: UsageService,
  ) {
    const apiKey = this.configService.get<string>('openai.apiKey');

    this.client = apiKey ? new OpenAI({ apiKey, maxRetries: 0 }) : null;
    this.logger.log(
      `OpenAI transcription ${
        this.client ? 'initialized' : 'DISABLED (no OPENAI_API_KEY)'
      }`,
    );
  }

  /** True si hay API key configurada. */
  get enabled(): boolean {
    return this.client !== null;
  }

  /**
   * Transcribe `audio` (español). El buffer se sube en memoria (no se
   * escribe a disco — serverless-safe, a diferencia del tmpfile de
   * functions). `recordUsage` es best-effort y nunca rompe el flujo.
   */
  async transcribe(
    audio: Buffer,
    filename: string,
    usageCtx?: Partial<UsageContext>,
  ): Promise<string> {
    if (!this.client) {
      throw new BadRequestException(
        'La transcripción de audio no está configurada (OPENAI_API_KEY).',
      );
    }

    const file = await toFile(audio, filename || 'audio.webm');
    const client = this.client;
    const { value: res, info } = await this.usageService.run(
      'transcribe',
      (model) =>
        client.audio.transcriptions.create({
          file,
          ...transcriptionOptions(model),
        }),
    );

    await this.usageService.record({
      provider: 'openai',
      model: info.model,
      routing: info,
      ...audioUsage(res, audio.length),
      userId: usageCtx?.userId ?? null,
      scope: usageCtx?.scope ?? 'user',
      feature: usageCtx?.feature ?? 'voice_transcribe',
    });

    return res.text;
  }
}
