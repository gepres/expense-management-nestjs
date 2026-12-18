import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
} from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import { isPromoActive } from '../../common/utils/promo.util';

export async function requestMetaLink(
  db: FirebaseFirestore.Firestore,
  userId: string,
  phone: string,
) {
  const phoneNumber =
    typeof phone === 'string' ? phone.replace(/[ ()-]/g, '') : '';
  if (!/^\+[1-9]\d{6,14}$/.test(phoneNumber)) {
    throw new BadRequestException(
      'Incluye el código de país, por ejemplo +51999999999.',
    );
  }

  const linkCode = randomBytes(16).toString('hex');
  const codeHash = createHash('sha256').update(linkCode).digest('hex');
  const expiresAt = new Date(Date.now() + 10 * 60_000);
  await db.runTransaction(async (tx) => {
    const user = (await tx.get(db.collection('users').doc(userId))).data();
    if (
      !user ||
      !(
        user.role === 'admin' ||
        user.role === 'pro' ||
        (user.role === 'promocional' && isPromoActive(user.promoExpiresAt))
      )
    ) {
      throw new ForbiddenException('Necesitas PRO para vincular WhatsApp.');
    }
    const current = await tx.get(
      db
        .collection('whatsapp_meta_links')
        .where('userId', '==', userId)
        .limit(1),
    );
    if (!current.empty) {
      throw new ConflictException('Desvincula primero tu número actual.');
    }
    // Una nueva solicitud invalida el código anterior del mismo usuario.
    tx.set(db.collection('whatsapp_link_requests').doc(userId), {
      phoneNumber,
      codeHash,
      expiresAt,
    });
  });
  return { pending: true, linkCode, expiresAt: expiresAt.toISOString() };
}

export async function removeMetaLink(
  db: FirebaseFirestore.Firestore,
  userId: string,
  deletingAccount = false,
) {
  const queued = await db.runTransaction(async (tx) => {
    let farewellQueued = false;
    // El perfil editable solo sirve para mostrar el estado en la web.
    const links = await tx.get(
      db.collection('whatsapp_meta_links').where('userId', '==', userId),
    );
    for (const link of links.docs) {
      // Solo la API autenticada genera esta salida. La hora se recibe del webhook firmado.
      // En vínculos anteriores sin marca de entrada se descuenta la vigencia del código.
      if (!deletingAccount && /^\+[1-9]\d{6,14}$/.test(link.id)) {
        const binding = link.data();
        const last =
          binding.lastInboundMs ??
          (binding.linkedAt?.toMillis?.() ?? 0) - 600000;
        const now = Date.now();
        const until = last + 24 * 3600000;
        if (Number.isSafeInteger(last) && last <= now && until > now + 15000) {
          const out = db.collection('whatsapp_queue').doc();
          tx.create(out, {
            provider: 'meta',
            phoneNumber: link.id,
            metaUserId: userId,
            status: 'pending',
            retryCount: 0,
            createdAt: new Date(now),
            farewellUntilMs: until,
            message: '',
            webhookBody: {
              MessageSid: out.id,
              From: 'whatsapp:' + link.id,
              Body: '',
            },
          });
          farewellQueued = true;
        }
      }
      tx.delete(link.ref);
      // La clave de la acción pendiente usa el mismo UID, proveedor y teléfono que Functions.
      const owner = createHash('sha256')
        .update([userId, 'meta', link.id].join(':'))
        .digest('hex')
        .slice(0, 24);
      tx.delete(db.collection('whatsapp_actions').doc(owner));
    }
    tx.delete(db.collection('whatsapp_link_requests').doc(userId));
    const user = db.collection('users').doc(userId);
    if (deletingAccount) {
      tx.delete(user);
    } else {
      tx.update(user, {
        whatsappMetaPhone: null,
        whatsappMetaLinkedAt: null,
        updatedAt: new Date().toISOString(),
      });
    }
    return farewellQueued;
  });

  // El vínculo y la solicitud ya están revocados. Un teléfono se puede
  // reasignar, por eso solo se eliminan los mensajes que pertenecen al UID.
  if (!deletingAccount) return queued;
  const owned = db
    .collection('whatsapp_queue')
    .where('metaUserId', '==', userId)
    .limit(400);
  for (;;) {
    const page = await owned.get();
    if (page.empty) break;
    const batch = db.batch();
    for (const item of page.docs) batch.delete(item.ref);
    await batch.commit();
    if (page.size < 400) break;
  }
  return false;
}
