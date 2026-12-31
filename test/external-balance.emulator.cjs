// GIYC-2. Ejecutar tras npm run build en la API y en gastos-firebase-functions.
// FIRESTORE_EMULATOR_HOST=127.0.0.1:18867 node test/external-balance.emulator.cjs
// Solo emulador local vacío. Meta, la IA y la identidad de la web se simulan.
// La cola, la escritura de gastos, los dos disparadores y el débito son reales.
const assert = require('node:assert/strict');
const { randomUUID, createHash } = require('node:crypto');
const { createRequire } = require('node:module');
const path = require('node:path');
const { test } = require('node:test');
assert.match(process.env.FIRESTORE_EMULATOR_HOST || '', /^127\.0\.0\.1:\d+$/);
const projectId = 'demo-gastos-projection';
const secret = randomUUID();
delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
Object.assign(process.env, {
  GCLOUD_PROJECT: projectId,
  GOOGLE_CLOUD_PROJECT: projectId,
  FIREBASE_CONFIG: JSON.stringify({ projectId }),
  GCE_METADATA_HOST: '127.0.0.1:1',
  NO_PROXY: '127.0.0.1,localhost',
  WHATSAPP_PROVIDER: 'meta',
  META_PHONE_NUMBER_ID: '123',
  META_ACCESS_TOKEN: 'demo',
  ANTHROPIC_API_KEY: 'demo',
  OPENAI_API_KEY: 'demo',
  CRON_SECRET: secret,
  BACKEND_BASE_URL: '',
});

require('reflect-metadata');
const { Test } = require('@nestjs/testing');
const { Logger } = require('@nestjs/common');
const { ConfigService } = require('@nestjs/config');
const { initializeApp, deleteApp } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');
const {
  FirebaseAuthGuard,
} = require('../dist/src/common/guards/firebase-auth.guard');
const {
  AccountsController,
} = require('../dist/src/modules/accounts/accounts.controller');
const {
  AccountsService,
} = require('../dist/src/modules/accounts/accounts.service');
const {
  ExternalBalanceCron,
} = require('../dist/src/modules/expenses/external-balance.cron');
const {
  ExternalBalanceCronController,
} = require('../dist/src/modules/expenses/external-balance-cron.controller');
const bot = createRequire(
  path.resolve(__dirname, '../../gastos-firebase-functions/package.json'),
);
const { processWhatsAppQueue } = bot('./lib/index');
const { metaQueueItems } = bot('./lib/utils/meta-webhook');
const { enqueueMetaItem } = bot('./lib/services/meta-link.service');
const { AnthropicService } = bot('./lib/services/anthropic.service');
const { firestorePending, httpProjection, sweepPendingBalances } = bot(
  './lib/services/balance-sweep',
);
const { Timestamp, getFirestore: botDb } = bot('firebase-admin/firestore');
const botAdmin = bot('firebase-admin/app');

test(
  'Gasto de WhatsApp, proyección de saldo y lectura de la web',
  { timeout: 65000 },
  async (t) => {
    Logger.overrideLogger(false);
    const fb = initializeApp({ projectId }, 'projection');
    const apiDb = getFirestore(fb);
    const db = botDb();
    const uid = randomUUID();
    const phone = '+51999999999';
    const account = db.collection('accounts').doc();
    const user = db.collection('users').doc(uid);
    const expenses = db.collection('expenses');
    const service = { getFirestore: () => apiDb };
    const cron = new ExternalBalanceCron(service);
    const moduleRef = await Test.createTestingModule({
      controllers: [AccountsController, ExternalBalanceCronController],
      providers: [
        { provide: ExternalBalanceCron, useValue: cron },
        { provide: AccountsService, useValue: new AccountsService(service) },
        {
          provide: ConfigService,
          useValue: new ConfigService({ CRON_SECRET: secret }),
        },
      ],
    })
      .overrideGuard(FirebaseAuthGuard)
      .useValue({
        canActivate(ctx) {
          ctx.switchToHttp().getRequest().user = { uid };
          return true;
        },
      })
      .compile();
    const app = moduleRef.createNestApplication({ logger: false });
    t.after(async () => {
      await app.close();
      await Promise.all([deleteApp(fb), botAdmin.deleteApp(botAdmin.getApp())]);
    });
    app.setGlobalPrefix('api');
    await app.listen(0, '127.0.0.1');
    const base = (await app.getUrl()) + '/api';
    assert.match(base, /^http:\/\/127\.0\.0\.1:\d+\/api$/);
    process.env.BACKEND_BASE_URL = base;
    const endpoint = base + '/expenses/cron/balance-run';
    const localFetch = global.fetch;
    let failImmediate = true;
    const calls = [];
    const replies = [];
    t.mock.method(
      AnthropicService.prototype,
      'classifyAgainstTaxonomy',
      async () => 'comida',
    );
    t.mock.method(
      AnthropicService.prototype,
      'parseExpenseMessage',
      async () => ({ success: false }),
    );
    t.mock.method(global, 'fetch', async (url, options) => {
      if (String(url).endsWith('/123/messages')) {
        replies.push(JSON.parse(options.body));
        return Response.json({});
      }
      assert.equal(url, endpoint, 'Se bloqueó una salida no local');
      assert.equal(options.headers.Authorization, 'Bearer ' + secret);
      const response = failImmediate
        ? Promise.resolve(new Response('', { status: 503 }))
        : localFetch(url, { ...options, redirect: 'error' });
      calls.push(response);
      return response;
    });
    assert.equal(
      (await expenses.limit(1).get()).empty,
      true,
      'Usa un emulador vacío',
    );
    const now = Timestamp.now();
    await user.set({
      role: 'pro',
      name: 'Demo',
      whatsappMetaPhone: phone,
      whatsappMetaLinkedAt: now,
    });
    await db
      .collection('whatsapp_meta_links')
      .doc(phone)
      .set({ userId: uid, linkedAt: now });
    await account.set({
      userId: uid,
      isDefault: true,
      status: 'active',
      name: 'Demo',
      currency: 'PEN',
      bankBalance: 100,
      cashBalance: 20,
      createdAt: now,
      updatedAt: now,
    });
    await user.collection('categories').doc('comida').set({ nombre: 'comida' });
    for (const [id, nombre] of [
      ['efectivo', 'Efectivo'],
      ['yape', 'Yape'],
    ]) {
      await user.collection('paymentMethods').doc(id).set({ nombre });
    }
    const sweep = () =>
      sweepPendingBalances({
        readPending: firestorePending(db),
        runProjection: httpProjection(base, secret),
        now: Date.now,
      });
    async function checkBalances(bank, cash) {
      const web = await localFetch(base + '/accounts/' + account.id, {
        redirect: 'error',
      });
      assert.equal(web.status, 200);
      for (const data of [await web.json(), (await account.get()).data()]) {
        assert.deepEqual([data.bankBalance, data.cashBalance], [bank, cash]);
      }
    }
    async function deliverTwice(body) {
      const id = randomUUID();
      const [item] = metaQueueItems(
        {
          object: 'whatsapp_business_account',
          entry: [
            {
              changes: [
                {
                  field: 'messages',
                  value: {
                    metadata: { phone_number_id: '123' },
                    messages: [
                      {
                        id,
                        from: phone.slice(1),
                        type: 'text',
                        text: { body },
                        timestamp: String(Math.floor(Date.now() / 1000)),
                      },
                    ],
                  },
                },
              ],
            },
          ],
        },
        '123',
      );
      await enqueueMetaItem(db, item);
      await assert.rejects(enqueueMetaItem(db, item), { code: 6 });
      const ref = db
        .collection('whatsapp_queue')
        .doc('meta_' + createHash('sha256').update(id).digest('hex'));
      const event = { data: await ref.get(), params: { queueId: ref.id } };
      const before = replies.length;
      await processWhatsAppQueue.run(event);
      await processWhatsAppQueue.run(event);
      assert.equal((await ref.get()).data().status, 'completed');
      assert.equal(replies.length, before + 1);
    }
    await t.test(
      'una entrega repetida y un fallo 503 dejan un solo gasto pendiente',
      async () => {
        await deliverTwice('5 comida del bolsillo');
        assert.equal(calls.length, 1);
        assert.equal((await calls[0]).status, 503);
        const snap = await expenses.get();
        assert.equal(snap.size, 1);
        assert.equal(snap.docs[0].get('balanceApplied'), false);
        assert.equal(
          (await localFetch(endpoint, { method: 'POST', redirect: 'error' }))
            .status,
          401,
        );
        await checkBalances(100, 20);
      },
    );
    await t.test(
      'el primer barrido descuenta efectivo y el segundo no repite el débito',
      async () => {
        failImmediate = false;
        const first = await sweep();
        assert.equal(first.outcome, 'applied');
        assert.equal(first.after, 0);
        await checkBalances(100, 15);
        assert.equal((await sweep()).outcome, 'idle');
        assert.equal(calls.length, 2);
        await checkBalances(100, 15);
      },
    );
    await t.test(
      'disparo y barrido simultáneos aplican una sola vez el gasto bancario',
      async () => {
        // Retener la primera lectura del lote hasta que ambos hayan seleccionado el mismo gasto.
        const apply = cron.aplicarUno.bind(cron);
        const ids = [];
        let release;
        const both = new Promise((resolve) => {
          release = resolve;
        });
        const timeout = setTimeout(release, 8000);
        const transactions = [];
        t.mock.method(cron, 'aplicarUno', async (id) => {
          ids.push(id);
          if (ids.length === 2) release();
          await both;
          const pending = apply(id);
          transactions.push(pending);
          return pending;
        });
        try {
          await deliverTwice('12 comida con yape');
          const result = await sweep();
          // A los 3 s el bot deja de esperar, pero Firestore puede seguir
          // reintentando una transacción. Verificamos ambas en el servidor.
          const outcomes = await Promise.all(transactions);
          const [immediate] = await Promise.allSettled([calls[2]]);
          if (immediate.status === 'rejected') {
            assert.equal(immediate.reason.name, 'AbortError');
          } else {
            assert.equal(immediate.value.ok, true);
          }
          assert.equal(result.outcome, 'applied');
          assert.equal(calls.length, 4);
          assert.equal(ids.length, 2);
          assert.equal(ids[0], ids[1]);
          assert.deepEqual(outcomes.sort(), ['ok', 'skip']);
          assert.equal((await sweep()).outcome, 'idle');
          const all = await expenses.get();
          assert.equal(all.size, 2);
          for (const d of all.docs) assert.equal(d.get('balanceApplied'), true);
          await checkBalances(88, 15);
        } finally {
          clearTimeout(timeout);
          release();
        }
      },
    );
  },
);
