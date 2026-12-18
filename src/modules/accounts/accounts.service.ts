import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  FieldValue,
  Timestamp,
  type Transaction,
} from 'firebase-admin/firestore';
import { FirebaseService } from '../firebase/firebase.service';
import { ReconcileBalanceDto } from './dto/reconcile-balance.dto';
import { CreateAccountDto } from './dto/create-account.dto';
import { UpdateAccountDto } from './dto/update-account.dto';
import type {
  Account,
  AccountDocument,
  ReconciliationEntry,
  ReconciliationPage,
} from './interfaces/account.interface';

const COLLECTION = 'accounts';
const RECONCILIATIONS = 'reconciliations';
const HISTORY_PAGE_SIZE = 10;

// Ninguno de estos metadatos altera saldos, movimientos ni el historial.
function cardFields(dto: UpdateAccountDto, current?: AccountDocument) {
  if (dto.type === null)
    throw new BadRequestException('El tipo de cuenta es obligatorio.');
  const type = dto.type ?? current?.type;
  const eligible = type === 'bank' || type === 'card';
  if (
    dto.cardType != null &&
    (!eligible || !['credit', 'debit'].includes(dto.cardType))
  ) {
    throw new BadRequestException(
      'Solo Banco y Tarjeta admiten crédito o débito.',
    );
  }
  const cardType = eligible
    ? dto.cardType === undefined
      ? current?.cardType
      : (dto.cardType ?? undefined)
    : undefined;
  const allowLimit = cardType === 'credit' || (type === 'card' && !cardType);
  const limit = dto.creditLimit;
  if (
    limit != null &&
    (!allowLimit ||
      !Number.isFinite(limit) ||
      limit < 0 ||
      !Number.isSafeInteger(Math.round(limit * 100)) ||
      Math.round(limit * 100) / 100 !== limit)
  ) {
    throw new BadRequestException(
      'El límite requiere crédito o una tarjeta sin modalidad y un importe no negativo de hasta dos decimales.',
    );
  }
  const creditLimit = allowLimit
    ? limit === undefined
      ? current?.creditLimit
      : (limit ?? undefined)
    : undefined;
  return { cardType, creditLimit };
}

function historyEntry(
  currency: string,
  reference: NonNullable<AccountDocument['reconciliation']>,
): ReconciliationEntry {
  const {
    at,
    previousBank,
    previousCash,
    bank,
    cash,
    sequence = 1,
  } = reference;
  return { sequence, currency, at, previousBank, previousCash, bank, cash };
}

function checkedCents(n: number): number {
  if (!Number.isSafeInteger(n))
    throw new BadRequestException('Importe no válido en la cuenta.');
  return n;
}

function cents(value: unknown): number {
  return checkedCents(Math.round(Number(value) * 100));
}

@Injectable()
export class AccountsService {
  private readonly logger = new Logger(AccountsService.name);

  constructor(private readonly firebaseService: FirebaseService) {}

  // ==========================================================================
  // HELPERS
  // ==========================================================================

  private collection() {
    return this.firebaseService.getFirestore().collection(COLLECTION);
  }

  private toAccount(id: string, data: AccountDocument): Account {
    return {
      ...data,
      id,
      createdAt: data.createdAt.toDate().toISOString(),
      updatedAt: data.updatedAt.toDate().toISOString(),
    };
  }

  private async assertOwnership(userId: string, accountId: string) {
    const doc = await this.collection().doc(accountId).get();
    if (!doc.exists) throw new NotFoundException('Cuenta no encontrada');
    const data = doc.data() as AccountDocument;
    if (data.userId !== userId)
      throw new NotFoundException('Cuenta no encontrada');
    return { ref: doc.ref, data, lastUpdateTime: doc.updateTime };
  }

  /**
   * Si el usuario no tiene una cuenta default y se está creando/actualizando una,
   * la primera siempre se marca como default.
   */
  private async resolveDefaultFlag(
    userId: string,
    requestedDefault: boolean | undefined,
    accountIdBeingUpdated?: string,
  ): Promise<boolean> {
    if (requestedDefault === true) return true;
    if (requestedDefault === false) {
      // Si está intentando desmarcar la única default → no permitir si es la única
      if (accountIdBeingUpdated) {
        const others = await this.collection()
          .where('userId', '==', userId)
          .where('isDefault', '==', true)
          .get();
        const otherDefaults = others.docs.filter(
          (d) => d.id !== accountIdBeingUpdated,
        );
        if (otherDefaults.length === 0) return true; // mantener como default
      }
      return false;
    }
    // requestedDefault === undefined → primera cuenta del usuario es default
    const existing = await this.collection()
      .where('userId', '==', userId)
      .limit(1)
      .get();
    return existing.empty;
  }

  /**
   * Si esta cuenta queda como default, desmarcar las otras.
   */
  private async unsetOtherDefaults(
    userId: string,
    accountIdToKeep: string,
  ): Promise<void> {
    const snapshot = await this.collection()
      .where('userId', '==', userId)
      .where('isDefault', '==', true)
      .get();

    const batch = this.firebaseService.getFirestore().batch();
    let count = 0;
    snapshot.forEach((doc) => {
      if (doc.id !== accountIdToKeep) {
        batch.update(doc.ref, { isDefault: false, updatedAt: Timestamp.now() });
        count++;
      }
    });
    if (count > 0) await batch.commit();
  }

  // ==========================================================================
  // CRUD
  // ==========================================================================

  async create(userId: string, dto: CreateAccountDto): Promise<Account> {
    const card = cardFields(dto);

    const initialBankBalance = dto.initialBankBalance ?? 0;
    const initialCashBalance = dto.initialCashBalance ?? 0;
    const isDefault = await this.resolveDefaultFlag(userId, dto.isDefault);

    const now = Timestamp.now();
    const docData: AccountDocument = {
      userId,
      name: dto.name.trim(),
      type: dto.type,
      currency: dto.currency.toUpperCase(),
      initialBankBalance,
      initialCashBalance,
      bankBalance: initialBankBalance,
      cashBalance: initialCashBalance,
      includeInTotal: dto.includeInTotal ?? true,
      isDefault,
      status: 'active',
      createdAt: now,
      updatedAt: now,
    };

    if (dto.bank) docData.bank = dto.bank.trim();
    if (dto.icon) docData.icon = dto.icon;
    if (dto.color) docData.color = dto.color;
    if (card.cardType) docData.cardType = card.cardType;
    if (card.creditLimit !== undefined) docData.creditLimit = card.creditLimit;

    const docRef = await this.collection().add(docData);

    if (isDefault) {
      await this.unsetOtherDefaults(userId, docRef.id);
    }

    this.logger.log(`Account created: ${docRef.id} (user: ${userId})`);
    return this.toAccount(docRef.id, docData);
  }

  async findAll(
    userId: string,
    opts: { includeArchived?: boolean } = {},
  ): Promise<Account[]> {
    let query = this.collection().where('userId', '==', userId);
    if (!opts.includeArchived) {
      query = query.where('status', '==', 'active');
    }

    const snapshot = await query.get();
    const accounts = snapshot.docs.map((doc) =>
      this.toAccount(doc.id, doc.data() as AccountDocument),
    );

    // Sort en memoria (no requiere índice compuesto extra):
    // 1. default primero, 2. por nombre asc
    accounts.sort((a, b) => {
      if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

    return accounts;
  }

  async findOne(userId: string, id: string): Promise<Account> {
    const { data } = await this.assertOwnership(userId, id);
    return this.toAccount(id, data);
  }

  async update(
    userId: string,
    id: string,
    dto: UpdateAccountDto,
  ): Promise<Account> {
    const { ref, data } = await this.assertOwnership(userId, id);

    const updates: Partial<AccountDocument> = { updatedAt: Timestamp.now() };

    if (dto.name !== undefined) updates.name = dto.name.trim();
    if (dto.type !== undefined) updates.type = dto.type;
    if (dto.bank !== undefined) updates.bank = dto.bank.trim();
    if (dto.icon !== undefined) updates.icon = dto.icon;
    if (dto.color !== undefined) updates.color = dto.color;
    if (dto.includeInTotal !== undefined)
      updates.includeInTotal = dto.includeInTotal;
    const card = cardFields(dto, data);
    if (card.cardType && card.cardType !== data.cardType)
      updates.cardType = card.cardType;
    if (card.creditLimit !== undefined && card.creditLimit !== data.creditLimit)
      updates.creditLimit = card.creditLimit;
    if (dto.status !== undefined) {
      // No permitir archivar la cuenta default si hay otras activas
      if (dto.status === 'archived' && data.isDefault) {
        const actives = await this.collection()
          .where('userId', '==', userId)
          .where('status', '==', 'active')
          .get();
        if (actives.size > 1) {
          throw new ConflictException(
            'No puedes archivar la cuenta predeterminada. Marca otra como default primero.',
          );
        }
      }
      updates.status = dto.status;
    }

    if (dto.isDefault !== undefined) {
      const newDefault = await this.resolveDefaultFlag(
        userId,
        dto.isDefault,
        id,
      );
      updates.isDefault = newDefault;
    }

    await ref.update({
      ...updates,
      ...(data.cardType && !card.cardType
        ? { cardType: FieldValue.delete() }
        : {}),
      ...(data.creditLimit !== undefined && card.creditLimit === undefined
        ? { creditLimit: FieldValue.delete() }
        : {}),
    });

    if (updates.isDefault === true) {
      await this.unsetOtherDefaults(userId, id);
    }

    const fresh = await ref.get();
    return this.toAccount(id, fresh.data() as AccountDocument);
  }

  async remove(userId: string, id: string, force = false): Promise<void> {
    const { ref, data, lastUpdateTime } = await this.assertOwnership(
      userId,
      id,
    );

    // Si tiene gastos asociados, no permitir hard delete a menos que force=true
    if (!force) {
      const expensesUsing = await this.firebaseService
        .getFirestore()
        .collection('expenses')
        .where('userId', '==', userId)
        .where('accountId', '==', id)
        .limit(1)
        .get();
      if (!expensesUsing.empty) {
        throw new ConflictException(
          'Esta cuenta tiene gastos asociados. Archívala en lugar de eliminarla, o usa ?force=true.',
        );
      }
    }

    // Si se concilió durante la comprobación de gastos, no borrar una versión distinta.
    await ref.delete({ lastUpdateTime });
    if (data.reconciliation?.sequence) {
      await this.firebaseService
        .getFirestore()
        .recursiveDelete(ref.collection(RECONCILIATIONS));
    }

    // Si era la default, marcar otra como default automáticamente
    if (data.isDefault) {
      const others = await this.collection()
        .where('userId', '==', userId)
        .where('status', '==', 'active')
        .limit(1)
        .get();
      if (!others.empty) {
        await others.docs[0].ref.update({
          isDefault: true,
          updatedAt: Timestamp.now(),
        });
      }
    }

    this.logger.log(`Account removed: ${id} (user: ${userId})`);
  }

  // ==========================================================================
  // SALDO Y RECÁLCULO
  // ==========================================================================

  // Siempre se obtiene el saldo teórico sin conciliaciones anteriores.
  // No se filtra por fecha económica: una compra registrada hoy puede ser de ayer.
  private async ledger(
    tx: Transaction,
    userId: string,
    id: string,
    data: AccountDocument,
  ) {
    const db = this.firebaseService.getFirestore();
    const byAccount = (collection: string, field = 'accountId') =>
      db
        .collection(collection)
        .where('userId', '==', userId)
        .where(field, '==', id);
    const [expenses, incoming, outgoing, movements] = await Promise.all([
      tx.get(byAccount('expenses')),
      tx.get(byAccount('transfers', 'toAccountId')),
      tx.get(byAccount('transfers', 'fromAccountId')),
      tx.get(byAccount('cash-movements')),
    ]);
    let pending = false;
    let bank = cents(data.initialBankBalance ?? 0);
    let cash = cents(data.initialCashBalance ?? 0);
    for (const doc of expenses.docs) {
      const exp = doc.data();
      if (exp.balanceApplied === false) pending = true;
      if (exp.balanceApplied === false || exp.balanceApplied === 'error')
        continue;
      if (exp.metodoPago === 'efectivo') cash -= cents(exp.monto);
      else bank -= cents(exp.monto);
    }
    for (const doc of incoming.docs) {
      const t = doc.data();
      bank += cents(t.amountConverted ?? t.amount);
    }
    for (const doc of outgoing.docs) {
      const t = doc.data();
      bank -= cents(t.amount) + cents(t.fee ?? 0);
    }
    for (const doc of movements.docs) {
      const movement = doc.data();
      if (movement.type === 'reversal' || movement.revertedBy) continue;
      const amount = cents(movement.amount);
      if (movement.type === 'income') {
        if (movement.destination === 'cash') cash += amount;
        else bank += amount;
      } else if (
        movement.type === 'withdrawal' ||
        movement.type === 'deposit_cash'
      ) {
        const toCash = movement.type === 'withdrawal' ? amount : -amount;
        bank -= toCash;
        cash += toCash;
      }
    }

    return { bank: checkedCents(bank), cash: checkedCents(cash), pending };
  }

  async listReconciliations(
    userId: string,
    id: string,
    before?: string,
  ): Promise<ReconciliationPage> {
    if (
      before !== undefined &&
      (typeof before !== 'string' ||
        !/^[1-9]\d*$/.test(before) ||
        !Number.isSafeInteger(Number(before)))
    ) {
      throw new BadRequestException('Página de conciliaciones no válida.');
    }
    const { ref, data } = await this.assertOwnership(userId, id);
    const latest = data.reconciliation;
    if (!latest) return { items: [], nextBefore: null };

    // Las cuentas antiguas conservan una referencia. Leerla no modifica el saldo.
    if (latest.sequence === undefined) {
      return {
        items:
          before === undefined || Number(before) > 1
            ? [historyEntry(data.currency, latest)]
            : [],
        nextBefore: null,
      };
    }
    let query = ref.collection(RECONCILIATIONS).orderBy('sequence', 'desc');
    if (before !== undefined) query = query.startAfter(Number(before));
    const page = await query.limit(HISTORY_PAGE_SIZE + 1).get();
    const items = page.docs
      .slice(0, HISTORY_PAGE_SIZE)
      .map((doc) => doc.data() as ReconciliationEntry);
    return {
      items,
      nextBefore:
        page.size > HISTORY_PAGE_SIZE ? items[items.length - 1].sequence : null,
    };
  }

  async reconcileBalance(
    userId: string,
    id: string,
    dto: ReconcileBalanceDto,
  ): Promise<Account> {
    const db = this.firebaseService.getFirestore();
    const ref = db.collection(COLLECTION).doc(id);
    return db.runTransaction(async (tx) => {
      const data = (await tx.get(ref)).data() as AccountDocument | undefined;
      if (!data || data.userId !== userId)
        throw new NotFoundException('Cuenta no encontrada');
      if (data.status !== 'active')
        throw new ConflictException(
          'Activa la cuenta antes de conciliar el saldo.',
        );
      const currentBank = cents(data.bankBalance),
        currentCash = cents(data.cashBalance);
      if (
        currentBank !== cents(dto.expectedBankBalance) ||
        currentCash !== cents(dto.expectedCashBalance) ||
        // Firestore Web trunca los submilisegundos y Admin.toDate redondea.
        (data.updatedAt.toDate().toISOString() !== dto.expectedUpdatedAt &&
          data.updatedAt.toMillis() !== Date.parse(dto.expectedUpdatedAt))
      ) {
        throw new ConflictException(
          'La cuenta cambió. Vuelve a abrir la conciliación y revisa los saldos.',
        );
      }
      const bank = cents(dto.bankBalance),
        cash = cents(dto.cashBalance);
      if (dto.scope === 'cash' && bank !== currentBank)
        throw new BadRequestException(
          'Al conciliar el bolsillo se conserva el saldo bancario.',
        );
      if (cash < 0 && cash !== currentCash)
        throw new BadRequestException('El efectivo no puede ser negativo.');
      if (bank === currentBank && cash === currentCash)
        return this.toAccount(id, data);
      const ledger = await this.ledger(tx, userId, id, data);
      if (ledger.pending)
        throw new ConflictException(
          'Hay gastos pendientes de descontar. Espera a que se actualice el saldo y vuelve a intentarlo.',
        );
      const now = Timestamp.now();
      // Sustituir el desfase en vez de sumarlo evita duplicarlo al conciliar
      // varias veces y conserva el objetivo aunque el saldo previo tuviera deriva.
      const previous = data.reconciliation;
      const sequence = previous ? (previous.sequence ?? 1) + 1 : 1;
      const reconciliation = {
        sequence,
        at: now.toDate().toISOString(),
        previousBank: currentBank / 100,
        previousCash: currentCash / 100,
        bank: bank / 100,
        cash: cash / 100,
        bankOffsetCents: checkedCents(bank - ledger.bank),
        cashOffsetCents: checkedCents(cash - ledger.cash),
      };
      const update = {
        bankBalance: dto.scope === 'cash' ? data.bankBalance : bank / 100,
        cashBalance: cash / 100,
        reconciliation,
        updatedAt: now,
      };
      // La misma transacción guarda el saldo y el historial, incluso con reintentos.
      const history = ref.collection(RECONCILIATIONS);
      if (previous && previous.sequence === undefined) {
        tx.create(history.doc('1'), historyEntry(data.currency, previous));
      }
      tx.create(
        history.doc(String(sequence)),
        historyEntry(data.currency, reconciliation),
      );
      tx.update(ref, update);
      return this.toAccount(id, { ...data, ...update });
    });
  }

  /** Conserva la referencia conciliada y aplica solo una vez los cambios del historial. */
  async recalculateBalance(userId: string, id: string): Promise<Account> {
    const db = this.firebaseService.getFirestore();
    const ref = db.collection(COLLECTION).doc(id);
    return db.runTransaction(async (tx) => {
      const data = (await tx.get(ref)).data() as AccountDocument | undefined;
      if (!data || data.userId !== userId)
        throw new NotFoundException('Cuenta no encontrada');
      const { bank, cash } = await this.ledger(tx, userId, id, data);
      const totals = {
        bankBalance:
          checkedCents(bank + (data.reconciliation?.bankOffsetCents ?? 0)) /
          100,
        cashBalance:
          checkedCents(cash + (data.reconciliation?.cashOffsetCents ?? 0)) /
          100,
        updatedAt: Timestamp.now(),
      };
      tx.update(ref, totals);
      return this.toAccount(id, { ...data, ...totals });
    });
  }
}
