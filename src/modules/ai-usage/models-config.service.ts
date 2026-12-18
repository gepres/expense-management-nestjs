import {
  BadRequestException,
  ConflictException,
  Injectable,
} from '@nestjs/common';
import { FieldValue } from 'firebase-admin/firestore';
import {
  isChoice,
  isRoute,
  modelCatalog,
  readRouting,
  resolveRoute,
  routingDoc,
  ratesFor,
  type RouteKey,
} from '@gastos/expense-ai';
import { FirebaseService } from '../firebase/firebase.service';
import { UpdateModelDto } from './dto/update-model.dto';

const groups: Array<[RouteKey, string, string[]]> = [
  [
    'vision',
    'Lectura de comprobantes',
    ['receipt_ocr', 'shared-receipt-scan', 'whatsapp_legacy_receipt_ocr'],
  ],
  ['primary', 'Gasto dictado', ['voice_expense']],
  [
    'helper',
    'Clasificación de categorías',
    ['category_classify', 'autocategorize'],
  ],
  [
    'chat',
    'Asistente, consultas y texto',
    [
      'assistant_chat',
      'chat',
      'metrics_ask',
      'expense_parse_text',
      'shopping_parse',
      'import_suggestions',
      'enhance_description',
      'analyze_expenses',
    ],
  ],
  [
    'analytics',
    'Análisis y humor financiero',
    ['metrics_insights', 'metrics_roast'],
  ],
  ['transcribe', 'Dictado', ['voice_transcribe']],
  ['image', 'Ilustraciones de métricas', ['metrics_image']],
  ['wa_primary', 'Interpretación de texto y voz', ['whatsapp_expense_parse']],
  ['wa_vision', 'Comprobantes con comentario', ['whatsapp_receipt_ocr']],
  [
    'wa_helper',
    'Fecha, categoría y pago',
    [
      'whatsapp_date_parse',
      'whatsapp_category_classify',
      'whatsapp_payment_disambiguation',
    ],
  ],
  ['wa_transcribe', 'Notas de voz', ['whatsapp_voice_transcription']],
];

@Injectable()
export class ModelsConfigService {
  constructor(private readonly firebase: FirebaseService) {}

  async getModelConfig() {
    const ref = this.firebase.getFirestore().doc(routingDoc);
    const [snap, history] = await Promise.all([
      ref.get(),
      ref.collection('changes').orderBy('version', 'desc').limit(20).get(),
    ]);
    const state = readRouting(snap.data());
    return {
      version: state.version,
      groups: groups.map(([key, grupo, features]) => {
        const { model: modelo, backup } = resolveRoute(key, state);
        const channel = key.startsWith('wa_') ? 'whatsapp' : 'web';
        const provider = modelo.startsWith('gpt-')
          ? ('openai' as const)
          : ('anthropic' as const);
        const rates = (model: string) =>
          ratesFor({ provider, model }, channel === 'web' ? process.env : {});
        return {
          key,
          grupo,
          features,
          channel,
          provider,
          modelo,
          backup,
          env: routingDoc,
          rates: rates(modelo),
          options: modelCatalog[key].map((model) => ({
            model,
            rates: rates(model),
          })),
        };
      }),
      changes: history.docs.map((d) => {
        const { key, from, to, version, createdAt } = d.data();
        return { key, from, to, version, at: createdAt.toDate().toISOString() };
      }),
      nota: 'Cada cambio se aplica a la siguiente solicitud de esa función. Si el modelo no está disponible, se intenta una vez con el respaldo. El consumo muestra el modelo que respondió.',
    };
  }

  async update(dto: UpdateModelDto, uid: string) {
    const { key, model, version } = dto;
    if (!isRoute(key) || !isChoice(key, model))
      throw new BadRequestException('Modelo incompatible con esta función.');
    const db = this.firebase.getFirestore();
    const ref = db.doc(routingDoc);
    await db.runTransaction(async (tx) => {
      const state = readRouting((await tx.get(ref)).data());
      if (state.version !== version)
        throw new ConflictException(
          'Otro administrador modificó los modelos. Actualiza el panel antes de guardar.',
        );
      const from = resolveRoute(key, state).model;
      if (from === model) return;
      const next = version + 1;
      const createdAt = FieldValue.serverTimestamp();
      tx.create(ref.collection('changes').doc(String(next)), {
        version: next,
        key,
        from,
        to: model,
        createdAt,
        updatedBy: uid,
      });
      tx.set(ref, {
        choices: { ...state.choices, [key]: model },
        version: next,
        updatedAt: createdAt,
        updatedBy: uid,
      });
    });
    return this.getModelConfig();
  }
}
