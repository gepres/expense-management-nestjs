// Solo para la API compilada y un emulador de Firestore local sin funciones de envío.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
require('reflect-metadata');
assert.equal(process.env.FIRESTORE_EMULATOR_HOST, '127.0.0.1:18862');
const projectId = 'demo-gastos-reconcile';
assert.equal(process.env.GCLOUD_PROJECT, projectId);
delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
process.env.FIREBASE_CONFIG = JSON.stringify({ projectId });
const { initializeApp } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');
const { Test } = require('@nestjs/testing');
const { ConfigService } = require('@nestjs/config');
const request = require('supertest');
const {
  WhatsappController,
} = require('../dist/src/modules/whatsapp/whatsapp.controller');
const {
  FirebaseAuthGuard,
} = require('../dist/src/common/guards/firebase-auth.guard');
const {
  FirebaseService,
} = require('../dist/src/modules/firebase/firebase.service');
const db = getFirestore(initializeApp({ projectId }));
const uid = 'demo-' + randomUUID();
const phone = '+51999999999';
const profile = db.collection('users').doc(uid);
const binding = db.collection('whatsapp_meta_links').doc(phone);
const pending = db.collection('whatsapp_link_requests').doc(uid);
const queue = db.collection('whatsapp_queue').where('metaUserId', '==', uid);
let app;
async function test() {
  const config = new ConfigService();
  const providers = Reflect.getMetadata(
    'design:paramtypes',
    WhatsappController,
  ).map((provide) => ({
    provide,
    useValue:
      provide === ConfigService
        ? config
        : provide === FirebaseService
          ? { getFirestore: () => db }
          : {},
  }));
  const moduleRef = await Test.createTestingModule({
    controllers: [WhatsappController],
    providers,
  })
    .overrideGuard(FirebaseAuthGuard)
    .useValue({
      canActivate: (ctx) => {
        ctx.switchToHttp().getRequest().user = { uid };
        return true;
      },
    })
    .compile();
  app = moduleRef.createNestApplication({ logger: false });
  app.setGlobalPrefix('api');
  await app.listen(0, '127.0.0.1');
  const http = request(app.getHttpServer());
  const unlink = () => http.post('/api/whatsapp/meta/unlink');
  await profile.set({
    role: 'pro',
    whatsappMetaPhone: phone,
    whatsappMetaLinkedAt: new Date(),
  });
  await binding.set({ userId: uid, lastInboundMs: Date.now() - 60000 });
  await pending.set({ phoneNumber: phone });
  const account = db.collection('accounts').doc(uid);
  await account.set({ userId: uid, bankBalance: 456.78, cashBalance: 8 });
  const before = (await account.get()).data();
  delete process.env.WHATSAPP_PROVIDER;
  const missing = await unlink().expect(400);
  assert.equal(
    missing.body.message,
    'El bot de WhatsApp aún no está configurado.',
  );
  assert.equal((await binding.get()).exists, true);
  assert.equal((await queue.get()).size, 0);
  console.log(
    'OK · reproducido el error sin proveedor. El vínculo sigue activo.',
  );
  process.env.WHATSAPP_PROVIDER = 'meta';
  const result = await unlink().expect(201);
  assert.deepEqual(result.body, { success: true, farewellQueued: true });
  assert.equal((await binding.get()).exists, false);
  assert.equal((await pending.get()).exists, false);
  assert.equal((await profile.get()).get('whatsappMetaPhone'), null);
  assert.equal((await profile.get()).get('whatsappMetaLinkedAt'), null);
  assert.equal((await profile.get()).get('role'), 'pro');
  assert.equal((await queue.get()).size, 1);
  assert.equal((await queue.get()).docs[0].get('provider'), 'meta');
  assert.deepEqual((await account.get()).data(), before);
  const repeated = await unlink().expect(201);
  assert.equal(repeated.body.farewellQueued, false);
  assert.equal((await queue.get()).size, 1);
  const relink = await http
    .post('/api/whatsapp/meta/link')
    .send({ phoneNumber: phone })
    .expect(201);
  assert.equal(relink.body.pending, true);
  assert.equal((await pending.get()).exists, true);
  assert.equal((await binding.get()).exists, false);
  console.log(
    'OK · desvinculación, despedida única en cola simulada, perfil y saldos intactos, nueva solicitud pendiente sin vinculación automática.',
  );
}
test()
  .catch((e) => {
    console.error(e.message, e.stack?.split('\n').slice(1, 4));
    process.exitCode = 1;
  })
  .finally(async () => {
    await app?.close();
    await db.terminate();
  });
