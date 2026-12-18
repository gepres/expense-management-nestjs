import { Timestamp } from 'firebase-admin/firestore';
import { AccountsService } from './accounts.service';
import { FirebaseService } from '../firebase/firebase.service';

it('reconcilia bolsillo, banco y abonos sin repetir débitos pendientes ni reversos', async () => {
  const docs = (rows: object[]) => ({ docs: rows.map((data) => ({ data: () => data })) });
  const account = {
    userId: 'u', initialBankBalance: 100, initialCashBalance: 20,
    createdAt: Timestamp.now(), updatedAt: Timestamp.now(),
  };
  const ledger: Record<string, object> = {
    'accounts/a': { data: () => account },
    'expenses/accountId': docs([
      { metodoPago: 'efectivo', monto: 12, balanceApplied: true },
      { metodoPago: 'yape', monto: 12.5 }, { monto: 12, balanceApplied: false },
      { monto: 45, balanceApplied: 'error' },
    ]),
    'transfers/toAccountId': docs([{ amountConverted: 12 }]),
    'transfers/fromAccountId': docs([{ amount: 5, fee: 1 }]),
    'cash-movements/accountId': docs([
      { type: 'withdrawal', amount: 30 }, { type: 'deposit_cash', amount: 5 },
      { type: 'income', destination: 'bank', amount: 50 },
      { type: 'income', destination: 'cash', amount: 10 },
      { type: 'income', amount: 5, revertedBy: 'rev' }, { type: 'reversal', amount: 5 },
    ]),
  };
  const tx = { get: (key: string) => Promise.resolve(ledger[key]), update: jest.fn() };
  const db = {
    collection: (name: string) => ({
      doc: (id: string) => name + '/' + id,
      where: () => ({ where: (field: string) => name + '/' + field }),
    }),
    runTransaction: (run: (t: typeof tx) => unknown) => run(tx),
  };
  const api = new AccountsService({ getFirestore: () => db } as unknown as FirebaseService);
  await expect(api.recalculateBalance('u', 'a')).resolves.toMatchObject({ bankBalance: 118.5, cashBalance: 43 });
  await expect(api.recalculateBalance('other', 'a')).rejects.toThrow('Cuenta no encontrada');
  expect(tx.update).toHaveBeenCalledTimes(1);
});
