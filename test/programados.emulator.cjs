// Desde la API ya compilada, con el emulador vacío escuchando en 127.0.0.1:18849.
// Solo se admiten datos sintéticos en un proyecto demo.
const assert = require('node:assert/strict');
const local = require('node:module').createRequire(
  process.cwd() + '/package.json',
);
const id = 'demo-gepres-programados';
assert.equal(process.env.FIRESTORE_EMULATOR_HOST, '127.0.0.1:18849');
delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
process.env.GCLOUD_PROJECT = id;
process.env.FIREBASE_CONFIG = JSON.stringify({ projectId: id });
local('reflect-metadata');
const { initializeApp } = local('firebase-admin/app');
const { getFirestore, Timestamp } = local('firebase-admin/firestore');
const db = getFirestore(initializeApp({ projectId: id }));
const { Test } = local('@nestjs/testing');
const { ConfigService } = local('@nestjs/config');
const { Logger, ValidationPipe } = local('@nestjs/common');
const request = local('supertest');
Logger.overrideLogger(false);
const base = './dist/src/modules/';
const get = (name) => local(base + 'programados/' + name + '.js');
const { ProgramadosCron } = get('programados.cron');
const { ProgramadosCronController } = get('programados-cron.controller');
const { ProgramadosService } = get('programados.service');
const { TransferenciasProgramadasService } = get(
  'transferencias-programadas.service',
);
const { ProgramadosController } = get('programados.controller');
const { TransferenciasProgramadasController } = get(
  'transferencias-programadas.controller',
);
const { FirebaseAuthGuard } = local(
  './dist/src/common/guards/firebase-auth.guard.js',
);
const { NotificacionesService } = local(
  base + 'notificaciones/notificaciones.service.js',
);
const { calcularProximaEjecucion: next } = get('utils/calcular-proxima');
const uid = 'usuario-de-ensayo';
const fb = { getFirestore: () => db },
  stats = { track: async () => {} };
const g = new ProgramadosService(fb, stats),
  t = new TransferenciasProgramadasService(fb, stats);
let fxFails = true,
  fxCalls = 0;
const rates = {
  getRate: async () => {
    fxCalls++;
    if (fxFails) throw Error('Fallo simulado FX');
    return 0.25;
  },
};
const cron = new ProgramadosCron(
  fb,
  g,
  t,
  new NotificacionesService(fb),
  rates,
);
const col = (n) => db.collection(n);
const ref = (n, i) => col(n).doc(i);
const data = async (n, i) => (await ref(n, i).get()).data();
const rows = async (n, p) =>
  (await col(n).where('programadaId', '==', p).get()).docs.map((d) => d.data());
const hist = (p) => rows('ejecucionesProgramadas', p);
const acc = async (i, b = 100, h = 20, c = 'PEN') =>
  ref('accounts', i).set({
    userId: uid,
    currency: c,
    status: 'active',
    bankBalance: b,
    cashBalance: h,
  });
const balance = async (i) => {
  const v = await data('accounts', i);
  return [v.bankBalance, v.cashBalance];
};
const day = 86400000,
  now = Date.now();
const localNoon = (n) =>
  new Date(
    new Date(now + n * day - 5 * 3600000).toISOString().slice(0, 10) +
      'T17:00:00.000Z',
  );
const tomorrow = localNoon(1).toISOString(),
  due = localNoon(-1);
const G = 'gastosProgramados',
  T = 'transferenciasProgramadas';
const setDue = async (c, p, d = due) =>
  ref(c, p).update({
    proximaEjecucion: Timestamp.fromDate(d),
    fechaInicio: Timestamp.fromDate(d),
  });
const common = {
  monto: 10,
  moneda: 'PEN',
  cuentaOrigenId: 'A',
  hora: '12:00',
  zonaHoraria: 'America/Lima',
  fechaInicio: tomorrow,
  frecuencia: 'diaria',
};
const expense = {
  ...common,
  frecuencia: 'quincenal',
  metodoPago: 'efectivo',
  categoria: 'comida',
  descripcion: 'Ensayo',
};
const transfer = { ...common, cuentaDestinoId: 'B', monto: 30 };
let app;
async function run() {
  assert.equal(
    (await col('accounts').limit(1).get()).size,
    0,
    'Usa un emulador vacío',
  );
  const module = await Test.createTestingModule({
    controllers: [
      ProgramadosCronController,
      ProgramadosController,
      TransferenciasProgramadasController,
    ],
    providers: [
      { provide: ProgramadosService, useValue: g },
      { provide: TransferenciasProgramadasService, useValue: t },
      { provide: ProgramadosCron, useValue: cron },
      {
        provide: ConfigService,
        useValue: {
          get: (k) => (k === 'CRON_SECRET' ? 'demo-local' : undefined),
        },
      },
    ],
  })
    .overrideGuard(FirebaseAuthGuard)
    .useValue({
      canActivate: (ctx) => {
        ctx.switchToHttp().getRequest().user = { uid };
        return true;
      },
    })
    .compile();
  app = module.createNestApplication({ logger: false });
  app.setGlobalPrefix('api');
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: true,
    }),
  );
  await app.listen(0, '127.0.0.1');
  const http = request(app.getHttpServer()),
    url = '/api/programados/',
    trigger = url + 'cron/run';
  const tick = async (status = 200) => {
    const r = await http
      .post(trigger)
      .set('Authorization', 'Bearer demo-local');
    assert.equal(r.status, status, JSON.stringify(r.body));
    assert.equal(r.body.ok, status === 200);
    return r.body.resumen;
  };
  const create = async (kind, dto) => {
    const r = await http.post(url + kind).send(dto);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.ok(r.body.id);
    return r.body.id;
  };
  const gasto = (x) => create('gastos', { ...expense, ...x }),
    transf = (x) => create('transferencias', { ...transfer, ...x });
  await http.post(trigger).expect(401);
  await Promise.all([acc('A'), acc('B', 10), acc('C', 5, 0, 'USD')]);
  const diario = await http
    .post(url + 'gastos')
    .send({ ...expense, frecuencia: 'diaria' });
  assert.equal(diario.status, 201);
  console.log('OK alta de gasto diario');
  const userTime = new Date(
    localNoon(3).getTime() + 6 * 3600 * 1000 + 45 * 60000,
  );
  for (const [kind, body] of [
    ['gastos', expense],
    ['transferencias', transfer],
  ]) {
    const r = await http
      .post(url + kind)
      .send({
        ...body,
        frecuencia: 'unica',
        fechaUnica: userTime.toISOString(),
      });
    assert.equal(r.status, 201);
    assert.equal(r.body.proximaEjecucion, userTime.toISOString());
    assert.equal(r.body.hora, '18:45');
    console.log(
      kind,
      'fecha unica',
      r.status,
      'elegida',
      userTime.toISOString(),
      'programada',
      r.body.proximaEjecucion,
    );
  }
  const g1 = await gasto({
      frecuencia: 'semanal',
      diaEjecucion: due.getUTCDay(),
    }),
    t1 = await transf({ frecuencia: 'semanal', diaEjecucion: due.getUTCDay() });
  await tick();
  assert.deepEqual(await balance('A'), [100, 20]);
  await http
    .post(url + 'gastos/' + g1 + '/pause')
    .expect((r) => assert.equal(r.body.activo, false));
  await setDue(G, g1);
  await tick();
  assert.equal((await hist(g1)).length, 0);
  await http
    .post(url + 'gastos/' + g1 + '/resume')
    .expect((r) => assert.equal(r.body.activo, true));
  await setDue(G, g1);
  await setDue(T, t1);
  await Promise.all([tick(), tick()]);
  await tick();
  assert.deepEqual(await balance('A'), [70, 10]);
  assert.deepEqual(await balance('B'), [40, 20]);
  for (const [p, c, record, kind] of [
    [g1, G, 'expenses', 'gastos'],
    [t1, T, 'transfers', 'transferencias'],
  ]) {
    assert.deepEqual(
      (await hist(p)).map((r) => r.estado),
      ['exitosa'],
    );
    assert.equal((await rows(record, p)).length, 1);
    assert.equal(
      (await data(c, p)).proximaEjecucion.toMillis(),
      due.getTime() + 7 * day,
    );
    await http
      .get(url + kind + '/' + p + '/ejecuciones')
      .expect(200)
      .expect((r) => assert.equal(r.body.length, 1));
  }
  console.log(
    'OK HTTP local, alta, pausa y reanudación, futuros, concurrencia, historial, fechas +7d y saldos exactos',
  );
  const once = await gasto({
    frecuencia: 'unica',
    fechaUnica: tomorrow,
    metodoPago: 'yape',
    monto: 7.5,
  });
  await setDue(G, once);
  await tick();
  await tick();
  assert.equal((await data(G, once)).activo, false);
  assert.deepEqual(await balance('A'), [62.5, 10]);
  const failedG = await gasto({ monto: 500 }),
    failedT = await transf({ monto: 500 });
  for (const [c, p] of [
    [G, failedG],
    [T, failedT],
  ])
    await setDue(c, p);
  await tick();
  for (const [c, p] of [
    [G, failedG],
    [T, failedT],
  ]) {
    assert.equal((await hist(p))[0].estado, 'saldo_insuficiente');
    assert.equal((await rows('notificaciones', p)).length, 1);
    assert.equal(
      (await data(c, p)).proximaEjecucion.toMillis(),
      due.getTime() +
        (c === G ? 15 : localNoon(0).getTime() < Date.now() ? 2 : 1) * day,
    );
    await ref(c, p).update({ activo: false });
  }
  assert.deepEqual(await balance('A'), [62.5, 10]);
  assert.deepEqual(await balance('B'), [40, 20]);
  const fixed = await transf({
    cuentaDestinoId: 'C',
    monedaDestino: 'USD',
    exchangeRate: 0.25,
    monto: 20,
    frecuencia: 'unica',
    fechaUnica: tomorrow,
  });
  await setDue(T, fixed);
  await tick();
  await tick();
  assert.deepEqual(await balance('A'), [42.5, 10]);
  assert.deepEqual(await balance('C'), [10, 0]);
  assert.equal((await data(T, fixed)).activo, false);
  console.log(
    'OK gasto único banco, falta de saldo y aviso en ambos, transferencia única PEN/USD de tasa fija, sin doble cargo',
  );
  await acc('D');
  const bad = await gasto({ cuentaOrigenId: 'D' });
  await setDue(G, bad);
  await ref('accounts', 'D').delete();
  const fx = await transf({
    cuentaDestinoId: 'C',
    monedaDestino: 'USD',
    usarTasaActual: true,
  });
  await setDue(T, fx);
  const status = await tick(503);
  assert.equal(status.pausada, 1);
  assert.equal(status.reintento, 1);
  assert.equal((await data(G, bad)).activo, false);
  assert.equal((await rows('notificaciones', bad)).length, 1);
  assert.equal((await hist(fx))[0].estado, 'fallida');
  assert.equal((await rows('transfers', fx)).length, 0);
  await acc('D');
  fxFails = false;
  await tick();
  await tick();
  assert.equal((await hist(fx))[0].estado, 'exitosa');
  assert.equal((await hist(fx))[0].intentos, 2);
  assert.equal((await rows('transfers', fx)).length, 1);
  assert.deepEqual(await balance('A'), [12.5, 10]);
  assert.deepEqual(await balance('C'), [17.5, 0]);
  assert.equal((await rows('expenses', bad)).length, 0);
  console.log(
    'OK cuenta ausente pausada y aviso, cotización fallida y recuperada una sola vez',
  );
  await acc('E');
  const stale = await gasto({ cuentaOrigenId: 'E' });
  await setDue(G, stale);
  await col('ejecucionesProgramadas')
    .doc(stale + '_' + due.toISOString())
    .set({
      estado: 'pending',
      programadaId: stale,
      fechaEjecutada: Timestamp.fromDate(due),
    });
  await tick();
  await tick();
  assert.equal((await hist(stale))[0].estado, 'exitosa');
  assert.equal((await rows('expenses', stale)).length, 1);
  console.log(
    'PENDING antiguo',
    (await hist(stale))[0].estado,
    'gastos creados',
    (await rows('expenses', stale)).length,
  );
  const same = await transf({});
  const edit = await http
    .patch(url + 'transferencias/' + same)
    .send({ cuentaDestinoId: 'A' });
  console.log(
    'Edición parcial mismo origen y destino',
    edit.status,
    edit.body.cuentaDestinoId === edit.body.cuentaOrigenId &&
      !!edit.body.cuentaOrigenId,
  );
  assert.equal(edit.status, 400);
  await http
    .patch(url + 'transferencias/' + same)
    .send({ cuentaOrigenId: 'B' })
    .expect(400);
  await ref(T, same).update({ cuentaDestinoId: 'A' });
  const before = await balance('A');
  await setDue(T, same);
  const stopped = await tick(503);
  assert.equal(stopped.pausada, 1);
  assert.deepEqual(await balance('A'), before);
  assert.equal((await rows('transfers', same)).length, 0);
  const foreign = await transf({
    cuentaDestinoId: 'C',
    monedaDestino: 'USD',
    usarTasaActual: true,
    monto: 2,
  });
  fxFails = true;
  await setDue(T, foreign);
  for (let i = 0; i < 3; i++) await tick(503);
  assert.equal((await data(T, foreign)).activo, false);
  assert.equal((await hist(foreign))[0].intentos, 3);
  assert.deepEqual(await balance('A'), before);
  await tick();
  console.log(
    'OK misma cuenta rechazada antes de editar y ejecutar, tres fallos de divisa pausan sin mover saldos',
  );
  const futureStart = new Date('2030-04-20T17:00:00Z');
  const config = {
    zonaHoraria: 'America/Lima',
    hora: '12:00',
    fechaInicio: futureStart,
    ahora: new Date('2030-04-01T17:00:00Z'),
  };
  console.log(
    'Mensual inicio 20/04/2030 día 5',
    next({ ...config, frecuencia: 'mensual', diaEjecucion: 5 })?.toISOString(),
  );
  console.log(
    'Semanal creado con inicio anterior',
    next({
      ...config,
      frecuencia: 'semanal',
      fechaInicio: new Date('2030-03-01T17:00:00Z'),
      diaEjecucion: 2,
    })?.toISOString(),
  );
  console.log(
    'Mensual desde julio con corte 15/12',
    next({
      ...config,
      frecuencia: 'mensual',
      fechaInicio: new Date('2026-06-09T17:00:00Z'),
      ultimaEjecucion: new Date('2026-07-09T17:00:00Z'),
      diaEjecucion: 9,
      ahora: new Date('2026-12-15T17:00:00Z'),
    })?.toISOString(),
  );
  assert.equal(
    next({ ...config, frecuencia: 'mensual', diaEjecucion: 5 }).toISOString(),
    '2030-05-05T17:00:00.000Z',
  );
  assert.ok(
    next({
      ...config,
      frecuencia: 'semanal',
      fechaInicio: new Date('2030-03-01T17:00:00Z'),
      diaEjecucion: 2,
    }) >= config.ahora,
  );
  console.log('FIN. Solo emulador local.');
}
run()
  .catch((e) => {
    console.error(e.stack);
    process.exitCode = 1;
  })
  .finally(async () => {
    await app?.close();
    await db.terminate();
  });
