import { createHash } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
} from '@nestjs/common';
import { removeMetaLink, requestMetaLink } from './meta-link';

function mockStore(role = 'pro', linked = false) {
  const tx = {
    get: jest.fn(async (key: string) => {
      if (key === 'users/uid') return { data: () => ({ role }) };
      return { empty: !linked, docs: linked ? [{ ref: 'active' }] : [] };
    }),
    set: jest.fn(),
    update: jest.fn(),
    delete: jest.fn(),
  };
  const db = {
    collection: (name: string) => ({
      doc: (id: string) => name + '/' + id,
      where: (field: string, op: string, id: string) => {
        expect([name, field, op, id]).toEqual([
          'whatsapp_meta_links',
          'userId',
          '==',
          'uid',
        ]);
        return { limit: () => 'links' };
      },
    }),
    runTransaction: (callback: (transaction: typeof tx) => Promise<void>) =>
      callback(tx),
  } as unknown as FirebaseFirestore.Firestore;
  return { db, tx };
}

describe('Vinculación por WhatsApp Cloud API', () => {
  it('genera un código temporal sin vincular hasta que el teléfono confirme', async () => {
    const { db, tx } = mockStore();
    const before = Date.now();
    const result = await requestMetaLink(db, 'uid', '+51 999 999 999');
    expect(result.pending).toBe(true);
    expect(result.linkCode).toMatch(/^[0-9a-f]{32}$/);
    expect(Date.parse(result.expiresAt)).toBeGreaterThanOrEqual(
      before + 600_000,
    );
    expect(tx.set).toHaveBeenCalledWith('whatsapp_link_requests/uid', {
      phoneNumber: '+51999999999',
      codeHash: createHash('sha256').update(result.linkCode).digest('hex'),
      expiresAt: new Date(result.expiresAt),
    });
    expect(tx.update).not.toHaveBeenCalled();
    const second = await requestMetaLink(db, 'uid', '+51999999999');
    expect(second.linkCode).not.toEqual(result.linkCode);
  });

  it('rechaza números inválidos, usuarios sin PRO y vínculos anteriores', async () => {
    const standard = mockStore('standard');
    await expect(requestMetaLink(standard.db, 'uid', '+51')).rejects.toThrow(
      BadRequestException,
    );
    await expect(
      requestMetaLink(standard.db, 'uid', '+51999999999'),
    ).rejects.toThrow(ForbiddenException);
    expect(standard.tx.set).not.toHaveBeenCalled();
    const linked = mockStore('admin', true);
    await expect(
      requestMetaLink(linked.db, 'uid', '+51999999999'),
    ).rejects.toThrow(ConflictException);
    expect(linked.tx.set).not.toHaveBeenCalled();
  });

  it('al desvincular revoca el acceso y cualquier solicitud pendiente, sin borrar el perfil', async () => {
    const { db, tx } = mockStore('pro', true);
    await removeMetaLink(db, 'uid');
    expect(tx.delete).toHaveBeenCalledWith('active');
    expect(tx.delete).toHaveBeenCalledWith('whatsapp_link_requests/uid');
    expect(tx.delete).not.toHaveBeenCalledWith('users/uid');
    expect(tx.update).toHaveBeenCalledWith(
      'users/uid',
      expect.objectContaining({
        whatsappMetaPhone: null,
        whatsappMetaLinkedAt: null,
      }),
    );
  });

  it('al eliminar la cuenta limpia en lotes solo la cola del propietario por UID', async () => {
    const { db, tx } = mockStore('pro', true);
    const queue = jest
      .fn()
      .mockResolvedValueOnce({
        empty: false,
        size: 400,
        docs: Array.from({ length: 400 }, (_, i) => ({ ref: 'entrada-' + i })),
      })
      .mockResolvedValueOnce({
        empty: false,
        size: 1,
        docs: [{ ref: 'ultima' }],
      });
    const batch = { delete: jest.fn(), commit: jest.fn() };
    const collection = db.collection;
    const withQueue = {
      ...db,
      collection: (name: string) =>
        name === 'whatsapp_queue'
          ? {
              where: (field: string, op: string, value: string) => {
                expect(tx.delete).toHaveBeenCalledWith('users/uid');
                expect(tx.delete).toHaveBeenCalledWith(
                  'whatsapp_link_requests/uid',
                );
                expect(tx.delete).toHaveBeenCalledWith('active');
                expect([field, op, value]).toEqual(['metaUserId', '==', 'uid']);
                return {
                  limit: (n: number) => {
                    expect(n).toBe(400);
                    return { get: queue };
                  },
                };
              },
            }
          : collection(name),
      batch: () => batch,
    } as unknown as FirebaseFirestore.Firestore;
    await removeMetaLink(withQueue, 'uid', true);
    expect(batch.delete).toHaveBeenCalledTimes(401);
    expect(batch.delete).toHaveBeenLastCalledWith('ultima');
    expect(batch.commit).toHaveBeenCalledTimes(2);
    expect(tx.update).not.toHaveBeenCalled();
  });
});

describe('Despedida de WhatsApp', () => {
  it.each([
    [1, true],
    [24, false],
    [25, false],
    [-1, false],
  ])('última entrada hace %i horas', async (hours, allowed) => {
    const tx = {
      get: async () => ({
        docs: [
          {
            id: '+51999999999',
            ref: 'ref',
            data: () => ({
              lastInboundMs: Date.now() - Number(hours) * 3600000,
            }),
          },
        ],
      }),
      delete: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    };
    const db = {
      collection: () => ({ doc: () => ({ id: 'event' }), where: () => ({}) }),
      runTransaction: (f: (t: typeof tx) => unknown) => f(tx),
    } as unknown as FirebaseFirestore.Firestore;
    expect(await removeMetaLink(db, 'uid')).toBe(allowed);
    expect(tx.create).toHaveBeenCalledTimes(allowed ? 1 : 0);
    expect(tx.delete).toHaveBeenCalledWith('ref');
    if (allowed)
      expect(tx.create).toHaveBeenCalledWith(
        { id: 'event' },
        expect.objectContaining({
          status: 'pending',
          provider: 'meta',
          metaUserId: 'uid',
          message: '',
        }),
      );
  });
});
