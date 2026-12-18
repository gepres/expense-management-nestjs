import { Timestamp } from 'firebase-admin/firestore';
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { AccountsService } from './accounts.service';
import type { FirebaseService } from '../firebase/firebase.service';

function fixture() {
  const at = Timestamp.fromMillis(1700000000000);
  const data = {
    userId: 'demo',
    status: 'active',
    currency: 'PEN',
    createdAt: at,
    updatedAt: at,
    initialBankBalance: 100,
    initialCashBalance: 20,
    bankBalance: 115.5,
    cashBalance: 38,
  };
  const expenses: Array<Record<string, unknown>> = [
    { metodoPago: 'yape', monto: 10.5 },
    { metodoPago: 'efectivo', monto: 2 },
  ];
  const ledger: Record<string, object[]> = {
    'expenses/accountId': expenses,
    'transfers/fromAccountId': [{ amount: 15, fee: 1 }],
    'transfers/toAccountId': [{ amount: 2, amountConverted: 12 }],
    'cash-movements/accountId': [
      { type: 'income', amount: 50 },
      { type: 'withdrawal', amount: 20 },
      { type: 'reversal', amount: 1 },
      { type: 'income', amount: 1, revertedBy: 'undo' },
    ],
  };
  const ref = {
    collection: (name: string) => ({
      doc: (id: string) => 'accounts/a/' + name + '/' + id,
    }),
  };
  const tx = {
    get: jest.fn(async (key: string | typeof ref) =>
      typeof key !== 'string'
        ? { data: () => data }
        : { docs: ledger[key].map((item) => ({ data: () => item })) },
    ),
    create: jest.fn(),
    update: jest.fn((key: typeof ref, patch: object) => {
      expect(key).toBe(ref);
      Object.assign(data, patch);
    }),
  };
  const db = {
    collection: (name: string) => ({
      doc: () => ref,
      where: () => ({ where: (field: string) => name + '/' + field }),
    }),
    runTransaction: (fn: (arg: typeof tx) => unknown) => fn(tx),
  };
  const service = new AccountsService({
    getFirestore: () => db,
  } as unknown as FirebaseService);
  const request = (bankBalance = '0.00', cashBalance = '0.00') => ({
    bankBalance,
    cashBalance,
    expectedBankBalance: data.bankBalance.toFixed(2),
    expectedCashBalance: data.cashBalance.toFixed(2),
    expectedUpdatedAt: data.updatedAt.toDate().toISOString(),
  });
  return { service, data, request, expenses, ledger, tx };
}
describe('Conciliar saldo sin alterar movimientos', () => {
  it('deja ambos saldos en cero y conserva la apertura y el historial al recalcular', async () => {
    const { service, request, ledger, tx } = fixture();
    const before = JSON.stringify(ledger);
    const result = await service.reconcileBalance('demo', 'a', request());
    expect(result).toMatchObject({
      bankBalance: 0,
      cashBalance: 0,
      initialBankBalance: 100,
      initialCashBalance: 20,
      reconciliation: {
        previousBank: 115.5,
        previousCash: 38,
        bank: 0,
        cash: 0,
      },
    });
    expect(tx.update).toHaveBeenCalledTimes(1);
    expect(Object.keys(tx.update.mock.calls[0][1]).sort()).toEqual([
      'bankBalance',
      'cashBalance',
      'reconciliation',
      'updatedAt',
    ]);
    expect(await service.recalculateBalance('demo', 'a')).toMatchObject({
      bankBalance: 0,
      cashBalance: 0,
    });
    expect(JSON.stringify(ledger)).toBe(before);
    expect(tx.create).toHaveBeenCalledTimes(1);
    expect(tx.create).toHaveBeenCalledWith('accounts/a/reconciliations/1', {
      sequence: 1,
      currency: 'PEN',
      at: result.reconciliation?.at,
      bank: 0,
      cash: 0,
      previousBank: 115.5,
      previousCash: 38,
    });
  });
  it('respeta el efectivo sin cambios, concilia al alza y conserva nuevos gastos', async () => {
    const { service, request, expenses, data, tx } = fixture();
    await service.reconcileBalance('demo', 'a', request('200.25', '38'));
    await service.reconcileBalance('demo', 'a', request('200.25', '38'));
    expect(tx.update).toHaveBeenCalledTimes(1);
    expect(data.cashBalance).toBe(38);
    expect(tx.create).toHaveBeenCalledTimes(1);
    expenses.push({ monto: 10.01, metodoPago: 'yape' });
    expect(await service.recalculateBalance('demo', 'a')).toMatchObject({
      bankBalance: 190.24,
      cashBalance: 38,
    });
    await service.reconcileBalance('demo', 'a', request('190.24', '5.33'));
    expect(tx.create).toHaveBeenCalledTimes(2);
    expect(tx.create).toHaveBeenLastCalledWith(
      'accounts/a/reconciliations/2',
      expect.objectContaining({
        sequence: 2,
        previousCash: 38,
        cash: 5.33,
        bank: 190.24,
      }),
    );
    expenses.push({ monto: 1.1, metodoPago: 'efectivo' });
    for (let i = 0; i < 2; i++)
      expect(await service.recalculateBalance('demo', 'a')).toMatchObject({
        bankBalance: 190.24,
        cashBalance: 4.23,
      });
  });
  it('rescata una sola vez la última referencia antigua sin guardar datos internos', async () => {
    const { service, request, data, tx } = fixture();
    const old = {
      at: '2026-09-01T10:30:00.000Z',
      previousBank: 150,
      previousCash: 20,
      bank: 115.5,
      cash: 38,
    };
    Object.assign(data, {
      reconciliation: { ...old, bankOffsetCents: 800, cashOffsetCents: 0 },
    });
    await service.reconcileBalance('demo', 'a', request());
    await service.reconcileBalance('demo', 'a', request('12.80', '0'));
    expect(tx.create).toHaveBeenCalledTimes(3);
    expect(tx.create).toHaveBeenNthCalledWith(
      1,
      'accounts/a/reconciliations/1',
      { ...old, currency: 'PEN', sequence: 1 },
    );
    expect(tx.create).toHaveBeenLastCalledWith(
      'accounts/a/reconciliations/3',
      expect.objectContaining({ sequence: 3, bank: 12.8, previousBank: 0 }),
    );
  });
  it('conciliar solo bolsillo conserva el banco y deja una entrada incluso tras recalcular', async () => {
    const { service, request, tx } = fixture();
    await expect(
      service.reconcileBalance('demo', 'a', { ...request(), scope: 'cash' }),
    ).rejects.toThrow(BadRequestException);
    expect(tx.create).not.toHaveBeenCalled();
    const result = await service.reconcileBalance('demo', 'a', {
      ...request('115.50', '0'),
      scope: 'cash',
    });
    expect(result).toMatchObject({ bankBalance: 115.5, cashBalance: 0 });
    expect(await service.recalculateBalance('demo', 'a')).toMatchObject({
      bankBalance: 115.5,
      cashBalance: 0,
    });
    expect(tx.create).toHaveBeenCalledTimes(1);
    expect(tx.create).toHaveBeenCalledWith(
      'accounts/a/reconciliations/1',
      expect.objectContaining({
        previousBank: 115.5,
        bank: 115.5,
        previousCash: 38,
        cash: 0,
      }),
    );
  });
  it('acepta la versión web con precisión submilisegundo sin admitir versiones anteriores', async () => {
    const { service, request, data } = fixture();
    data.updatedAt = new Timestamp(1700000000, 987654000);
    const webTime = new Date(data.updatedAt.toMillis()).toISOString();
    await expect(
      service.reconcileBalance('demo', 'a', {
        ...request(),
        expectedUpdatedAt: new Date(
          data.updatedAt.toMillis() - 1,
        ).toISOString(),
      }),
    ).rejects.toThrow(ConflictException);
    const result = await service.reconcileBalance('demo', 'a', {
      ...request(),
      expectedUpdatedAt: webTime,
    });
    expect(result.bankBalance).toBe(0);
  });
  it('corrige una diferencia previa aunque la cuenta ya estuviese desfasada', async () => {
    const { service, data, request } = fixture();
    data.bankBalance = 999;
    await service.reconcileBalance('demo', 'a', request('-18.20', '2'));
    expect(await service.recalculateBalance('demo', 'a')).toMatchObject({
      bankBalance: -18.2,
      cashBalance: 2,
    });
  });
  it('no pisa cambios simultáneos ni débitos pendientes, ni afecta otras cuentas', async () => {
    const { service, request, data, expenses, tx } = fixture();
    const dto = request();
    await expect(service.reconcileBalance('otro', 'a', dto)).rejects.toThrow(
      NotFoundException,
    );
    await expect(
      service.reconcileBalance('demo', 'a', request('0', '-5')),
    ).rejects.toThrow(BadRequestException);
    data.status = 'archived';
    await expect(service.reconcileBalance('demo', 'a', dto)).rejects.toThrow(
      ConflictException,
    );
    data.status = 'active';
    data.bankBalance -= 10;
    await expect(service.reconcileBalance('demo', 'a', dto)).rejects.toThrow(
      ConflictException,
    );
    expenses.push({ monto: 20, balanceApplied: false });
    await expect(
      service.reconcileBalance('demo', 'a', request()),
    ).rejects.toThrow(/pendientes/);
    expect(tx.update).not.toHaveBeenCalled();
    expect(tx.create).not.toHaveBeenCalled();
  });
});
