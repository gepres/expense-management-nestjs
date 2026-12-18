// Con la API compilada y Firestore Emulator en 127.0.0.1:18862.
// Solo datos ficticios y un proyecto demo local. No se carga la app de producción.
const assert = require('node:assert/strict');
assert.equal(process.env.FIRESTORE_EMULATOR_HOST, '127.0.0.1:18862');
delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
const projectId = 'demo-gastos-reconcile';
process.env.GCLOUD_PROJECT = projectId;
process.env.FIREBASE_CONFIG = JSON.stringify({ projectId });
require('reflect-metadata');
const { initializeApp } = require('firebase-admin/app');
const { getFirestore, Timestamp } = require('firebase-admin/firestore');
const { Test } = require('@nestjs/testing');
const { Logger, ValidationPipe } = require('@nestjs/common');
const request = require('supertest');
const {
  FirebaseAuthGuard,
} = require('../dist/src/common/guards/firebase-auth.guard');
const {
  AccountsService,
} = require('../dist/src/modules/accounts/accounts.service');
const {
  AccountsController,
} = require('../dist/src/modules/accounts/accounts.controller');
const {
  PresupuestosService,
} = require('../dist/src/modules/presupuestos/presupuestos.service');
const {
  ExpensesService,
} = require('../dist/src/modules/expenses/expenses.service');
const {
  CashMovementsService,
} = require('../dist/src/modules/cash-movements/cash-movements.service');
Logger.overrideLogger(false);
const db = getFirestore(initializeApp({ projectId }));
const fb = { getFirestore: () => db };
const accounts = new AccountsService(fb);
const budgets = new PresupuestosService(fb);
const expenses = new ExpensesService(fb, {}, budgets, {});
const movements = new CashMovementsService(fb);
const uid = 'demo-client';
let app;
async function main() {
  const mod = await Test.createTestingModule({
    controllers: [AccountsController],
    providers: [{ provide: AccountsService, useValue: accounts }],
  })
    .overrideGuard(FirebaseAuthGuard)
    .useValue({
      canActivate: (ctx) => {
        ctx.switchToHttp().getRequest().user = { uid };
        return true;
      },
    })
    .compile();
  app = mod.createNestApplication({ logger: false });
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    }),
  );
  await app.listen(0, '127.0.0.1');
  const http = request(app.getHttpServer());
  const account = await accounts.create(uid, {
    name: 'Demo soles',
    type: 'bank',
    currency: 'PEN',
    initialBankBalance: 450,
    initialCashBalance: 35,
  });
  const id = account.id;
  const path = '/accounts/' + id;
  const get = async () => (await http.get(path).expect(200)).body;
  const list = async (base = path, suffix = '') =>
    (await http.get(base + '/reconciliations' + suffix).expect(200)).body;
  assert.deepEqual(await list(), { items: [], nextBefore: null });
  for (const cursor of ['0', '-1', 'x', '1.2', '1&before=2']) {
    await http.get(path + '/reconciliations?before=' + cursor).expect(400);
  }
  const foreign = await accounts.create('someone-else', {
    name: 'Cuenta ajena',
    type: 'bank',
    currency: 'PEN',
  });
  await http.get('/accounts/' + foreign.id + '/reconciliations').expect(404);
  const post = (payload) => http.post(path + '/reconcile').send(payload);
  const payload = (a, b, c) => ({
    bankBalance: b,
    cashBalance: c,
    expectedBankBalance: a.bankBalance.toFixed(2),
    expectedCashBalance: a.cashBalance.toFixed(2),
    expectedUpdatedAt: a.updatedAt,
  });
  const common = {
    accountId: id,
    moneda: 'PEN',
    categoria: 'alimentacion',
    descripcion: 'Demo',
    fecha: '2026-10-07T12:00:00-05:00',
  };
  await expenses.create(uid, { ...common, monto: 35.9, metodoPago: 'yape' });
  await movements.withdraw(uid, id, { amount: 50 });
  await movements.addIncome(uid, id, {
    amount: 100,
    destination: 'bank',
    source: 'salary',
  });
  await budgets.create(uid, {
    accountId: id,
    bucket: 'alimentacion',
    mes: '2026-10',
    limite: 250,
  });
  const {
    TransfersService,
  } = require('../dist/src/modules/transfers/transfers.service');
  const transfers = new TransfersService(fb);
  const other = await accounts.create(uid, {
    name: 'Segunda cuenta demo',
    type: 'bank',
    currency: 'PEN',
    initialBankBalance: 100,
  });
  const readOther = async () =>
    (await db.collection('accounts').doc(other.id).get()).data();
  await transfers.create(uid, {
    fromAccountId: id,
    toAccountId: other.id,
    amount: 20,
    fee: 1,
  });
  await transfers.create(uid, {
    fromAccountId: other.id,
    toAccountId: id,
    amount: 21,
  });
  const otherBefore = await readOther();
  const stats = () => budgets.getResumenMensual(uid, id, '2026-10');
  const history = async () =>
    Promise.all(
      ['expenses', 'cash-movements', 'transfers', 'presupuestos'].map(
        async (name) =>
          (await db.collection(name).where('userId', '==', uid).get()).docs.map(
            (d) => [d.id, d.data()],
          ),
      ),
    );
  const a = await get();
  const oldStats = await stats();
  const before = await history();
  assert.deepEqual(
    before.map((docs) => docs.length),
    [1, 2, 2, 1],
  );
  assert.equal(oldStats.totalGastado, 35.9);
  assert.equal(oldStats.totalAsignado, 250);
  assert.equal(a.bankBalance, 464.1);
  assert.equal(a.cashBalance, 85);
  for (const invalid of ['', null, '1.009', '-', '1e4', false, {}, 'NaN']) {
    await post(payload(a, invalid, '0.00')).expect(400);
  }
  await post({ ...payload(a, '0', '0'), userId: 'demo-other' }).expect(400);
  await post(payload(a, '0', '-5')).expect(400);
  await post(payload(a, '0.00', '0.00')).expect(200);
  const zero = await get();
  assert.deepEqual([zero.bankBalance, zero.cashBalance], [0, 0]);
  assert.deepEqual(
    [zero.initialBankBalance, zero.initialCashBalance],
    [450, 35],
  );
  assert.deepEqual(await history(), before);
  assert.deepEqual(await readOther(), otherBefore);
  const initialHistory = await list();
  assert.deepEqual(initialHistory, {
    items: [
      {
        sequence: 1,
        at: zero.reconciliation.at,
        currency: 'PEN',
        previousBank: 464.1,
        previousCash: 85,
        bank: 0,
        cash: 0,
      },
    ],
    nextBefore: null,
  });
  await post(payload(zero, '0', '0')).expect(200);
  assert.deepEqual(await list(), initialHistory);
  assert.deepEqual((await list('/accounts/' + other.id)).items, []);
  const newStats = await stats();
  for (const key of [
    'totalGastado',
    'totalAsignado',
    'categorias',
    'efectivo',
    'general',
  ])
    assert.deepEqual(newStats[key], oldStats[key]);
  await post(payload(a, '10', '1')).expect(409);
  const recalc = async () =>
    (
      await http
        .post(path + '/recalculate')
        .send({})
        .expect(201)
    ).body;
  assert.equal((await recalc()).bankBalance, 0);
  await post(payload(await get(), '148.37', '10.60')).expect(200);
  await expenses.create(uid, {
    ...common,
    monto: 9.18,
    metodoPago: 'efectivo',
    fecha: '2026-12-01T16:00:00-05:00',
  });
  let check = await recalc();
  assert.deepEqual([check.bankBalance, check.cashBalance], [148.37, 1.42]);
  const pending = await db.collection('expenses').add({
    ...common,
    fecha: Timestamp.now(),
    userId: uid,
    metodoPago: 'yape',
    monto: 12,
    balanceApplied: false,
  });
  await post(payload(check, '0.00', '0.00')).expect(409);
  await pending.update({ balanceApplied: true });
  check = await recalc();
  assert.equal(check.bankBalance, 136.37);
  const results = await Promise.all([
    post(payload(check, '24.51', '1.42')),
    post(payload(check, '48.01', '1.42')),
  ]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
  const end = await get();
  assert.ok([24.51, 48.01].includes(end.bankBalance));
  assert.equal((await recalc()).bankBalance, end.bankBalance);
  await transfers.create(uid, {
    fromAccountId: id,
    toAccountId: other.id,
    amount: 9.15,
    fee: 0.35,
  });
  const afterTransfer = await recalc();
  assert.equal(
    afterTransfer.bankBalance,
    Number((end.bankBalance - 9.5).toFixed(2)),
  );
  assert.equal(afterTransfer.cashBalance, end.cashBalance);
  assert.equal((await readOther()).bankBalance, 108.15);
  const latest = await list();
  assert.deepEqual(
    latest.items.map((r) => r.sequence),
    [3, 2, 1],
  );
  assert.equal(latest.items[0].bank, end.bankBalance);
  assert.equal(latest.items[0].previousBank, 136.37);
  assert.deepEqual(latest.items[2], initialHistory.items[0]);

  // La versión anterior solo guardaba la referencia más reciente dentro de la cuenta.
  const legacy = await accounts.create(uid, {
    name: 'Anterior',
    type: 'bank',
    currency: 'USD',
    initialBankBalance: 100,
  });
  const legacyRef = db.collection('accounts').doc(legacy.id);
  const legacyPath = '/accounts/' + legacy.id;
  const old = {
    at: '2026-01-20T15:38:00.000Z',
    previousBank: 100,
    previousCash: 0,
    bank: 80,
    cash: 0,
  };
  await legacyRef.update({
    bankBalance: 80,
    reconciliation: { ...old, bankOffsetCents: -2000, cashOffsetCents: 0 },
  });
  const legacyItem = { ...old, sequence: 1, currency: 'USD' };
  assert.deepEqual((await list(legacyPath)).items, [legacyItem]);
  assert.equal((await legacyRef.collection('reconciliations').get()).size, 0);
  let version = await accounts.findOne(uid, legacy.id);
  const add = async (n) =>
    (
      await http
        .post(legacyPath + '/reconcile')
        .send(payload(version, String(n), '0'))
        .expect(200)
    ).body;
  for (let n = 2; n <= 12; n++) version = await add(n);
  const firstPage = await list(legacyPath);
  assert.deepEqual(
    firstPage.items.map((r) => r.sequence),
    [12, 11, 10, 9, 8, 7, 6, 5, 4, 3],
  );
  assert.equal(firstPage.nextBefore, 3);
  version = await add(13);
  const older = await list(legacyPath, '?before=' + firstPage.nextBefore);
  assert.deepEqual(
    older.items.map((r) => r.sequence),
    [2, 1],
  );
  assert.deepEqual(older.items[1], legacyItem);
  assert.equal(older.nextBefore, null);
  await accounts.update(uid, legacy.id, { status: 'archived' });
  assert.equal((await list(legacyPath)).items[0].sequence, 13);
  await http
    .post(legacyPath + '/reconcile')
    .send(payload(version, '50', '0'))
    .expect(409);
  assert.equal((await legacyRef.collection('reconciliations').get()).size, 13);
  await http.delete(legacyPath).expect(200);
  assert.equal((await legacyRef.collection('reconciliations').get()).size, 0);
  await http.get(legacyPath + '/reconciliations').expect(404);
  assert.deepEqual(await list(), latest);
  const beforePocket = await history();
  const beforeSecond = await readOther();
  const pocket = {
    ...payload(afterTransfer, afterTransfer.bankBalance.toFixed(2), '0.00'),
    scope: 'cash',
  };
  await post({ ...pocket, bankBalance: '0.00' }).expect(400);
  await post({ ...pocket, scope: 'other' }).expect(400);
  await post(pocket).expect(200);
  await post(pocket).expect(409);
  const pocketEnd = await recalc();
  assert.equal(pocketEnd.bankBalance, afterTransfer.bankBalance);
  assert.equal(pocketEnd.cashBalance, 0);
  assert.deepEqual(await history(), beforePocket);
  assert.deepEqual(await readOther(), beforeSecond);
  const cashHistory = (await list()).items;
  assert.deepEqual(cashHistory.slice(1), latest.items);
  assert.equal(cashHistory[0].previousBank, cashHistory[0].bank);
  assert.equal(cashHistory[0].previousCash, 1.42);
  assert.equal(cashHistory[0].cash, 0);
  const input = {
    name: 'Banco demo',
    type: 'bank',
    currency: 'PEN',
    initialBankBalance: 100,
  };
  const create = (body) => http.post('/accounts').send({ ...input, ...body });
  await create({ cardType: 'cash' }).expect(400);
  await create({ type: 'wallet', cardType: 'credit' }).expect(400);
  await create({ cardType: 'debit', creditLimit: 200 }).expect(400);
  const created = (
    await create({ cardType: 'credit', creditLimit: 300 }).expect(201)
  ).body;
  assert.equal(created.cardType, 'credit');
  const change = (patch) => http.patch('/accounts/' + created.id).send(patch);
  await change({ creditLimit: -2 }).expect(400);
  await change({ creditLimit: 1.001 }).expect(400);
  const debit = (await change({ cardType: 'debit' }).expect(200)).body;
  assert.equal(debit.creditLimit, undefined);
  assert.equal(debit.cardType, 'debit');
  assert.equal(debit.bankBalance, 100);
  await change({ creditLimit: 0 }).expect(400);
  assert.equal(
    (await change({ cardType: null }).expect(200)).body.cardType,
    undefined,
  );
  await change({ type: 'card', cardType: 'credit', creditLimit: 50.1 }).expect(
    200,
  );
  const switched = (await change({ type: 'savings' }).expect(200)).body;
  assert.equal(switched.cardType, undefined);
  assert.equal(switched.creditLimit, undefined);
  assert.equal(switched.bankBalance, 100);
  const {
    PaymentMethodsService,
  } = require('../dist/src/modules/payment-methods/payment-methods.service');
  const paymentService = new PaymentMethodsService(fb);
  const profile = db.collection('users').doc(uid);
  const ownMethod = profile.collection('paymentMethods').doc('visa-personal');
  await ownMethod.set({
    userId: uid,
    nombre: 'Visa personal',
    isDefault: false,
  });
  const linkedExpense = db.collection('expenses').doc('gasto-con-metodo');
  await linkedExpense.set({ userId: uid, metodoPago: ownMethod.id });
  await assert.rejects(
    paymentService.remove(uid, ownMethod.id),
    /utilizado en tus gastos/,
  );
  await linkedExpense.update({ userId: 'otra-persona' });
  const oldExpense = profile.collection('expenses').doc('gasto-viejo');
  await oldExpense.set({ paymentMethod: 'Visa personal' });
  await assert.rejects(
    paymentService.remove(uid, ownMethod.id),
    /utilizado en tus gastos/,
  );
  await oldExpense.delete();
  await paymentService.remove(uid, ownMethod.id);
  assert.equal((await ownMethod.get()).exists, false);
  console.log(
    'OK · protección al borrar métodos con gastos propios actuales o anteriores',
  );
  console.log(
    'OK · modalidad opcional, límite coherente y edición sin cambios en saldos',
  );
  console.log(
    'OK · bolsillo a cero sin modificar el banco, otras cuentas ni movimientos.',
  );
  console.log(
    'OK · historial aislado, sin duplicados, versión anterior, archivo, paginación estable y borrado de la cuenta ficticia.',
  );
  console.log(
    'OK · conciliación a cero, estadísticas y documentos intactos, apertura, recálculo, nuevo gasto, transferencias con comisión, segunda cuenta, importes inválidos, débito pendiente y concurrencia.',
  );
}
main()
  .catch((err) => {
    console.error(err.message, err.stack?.split('\n').slice(1, 4));
    process.exitCode = 1;
  })
  .finally(async () => {
    await app?.close();
    await db.terminate();
  });
