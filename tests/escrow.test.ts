import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import {
  buildDisputeVerdictCard,
  buildEscrowCard,
  buildStatusMessage,
  escapeHtml,
  formatMoney,
} from '../src/bot/cards.js';
import { InMemoryEscrowStore } from '../src/db/store.js';
import {
  generatePaymentLink,
  verifyPaystackSignature,
} from '../src/payments/paystack.js';

test('Escrow happy path: agreement -> payment -> funded -> shipped -> buyer release', async () => {
  const store = new InMemoryEscrowStore();
  await store.init();

  const chatId = -100123456;
  const buyerId = 101;
  const sellerId = 202;

  await store.upsertUser({
    telegramUserId: buyerId,
    username: 'alice_buyer',
    firstName: 'Alice',
  });
  await store.upsertUser({
    telegramUserId: sellerId,
    username: 'bob_seller',
    firstName: 'Bob',
  });

  const { escrow: draft, created } = await store.createOrUpdateDraftEscrow({
    chatId,
    itemDescription: 'iPhone 13 128GB <Unlocked>',
    amountKobo: 15_000_000,
    currency: 'NGN',
    agreedConditions: ['Battery health >= 85%', 'FaceID works'],
    deliveryDeadline: '48 hours',
    actorId: buyerId,
  });
  assert.equal(created, true);
  assert.equal(draft.status, 'AWAITING_AGREEMENT');

  // Same user cannot claim both roles
  const buyerAgree = await store.recordPartyAgreement({
    escrowId: draft.id,
    userId: buyerId,
    role: 'buyer',
  });
  assert.equal(buyerAgree.error, undefined);
  assert.equal(buyerAgree.transitionedToPayment, false);

  const duplicateRole = await store.recordPartyAgreement({
    escrowId: draft.id,
    userId: buyerId,
    role: 'seller',
  });
  assert.ok(duplicateRole.error);

  const sellerAgree = await store.recordPartyAgreement({
    escrowId: draft.id,
    userId: sellerId,
    role: 'seller',
  });
  assert.equal(sellerAgree.error, undefined);
  assert.equal(sellerAgree.transitionedToPayment, true);
  assert.equal(sellerAgree.escrow.status, 'AWAITING_PAYMENT');

  // Payment link falls back to /pay/:escrowId when no Paystack key is set
  const link = await generatePaymentLink({
    escrow: sellerAgree.escrow,
    publicBaseUrl: 'http://localhost:3000',
  });
  assert.equal(link.mode, 'mock');
  assert.equal(
    link.paymentUrl,
    `http://localhost:3000/pay/${sellerAgree.escrow.id}`,
  );

  const withLink = await store.setPaymentLink({
    escrowId: draft.id,
    paymentReference: link.paymentReference,
    paymentUrl: link.paymentUrl,
    actorId: buyerId,
  });
  assert.equal(withLink.paymentUrl, link.paymentUrl);

  // Mark funded (and verify idempotency)
  const funded1 = await store.markEscrowFunded({
    escrowId: draft.id,
    paymentReference: link.paymentReference,
    actorId: buyerId,
    source: 'demo_pay',
  });
  assert.equal(funded1.alreadyFunded, false);
  assert.equal(funded1.escrow.status, 'FUNDED');

  const funded2 = await store.markEscrowFunded({
    escrowId: draft.id,
    paymentReference: link.paymentReference,
    actorId: buyerId,
    source: 'paystack_webhook',
  });
  assert.equal(funded2.alreadyFunded, true);

  // Ship
  const shipped = await store.markAsShipped({
    escrowId: draft.id,
    trackingNote: 'GIGL Waybill #99881',
    actorId: sellerId,
  });
  assert.equal(shipped.status, 'IN_DELIVERY');

  // Seller cannot release
  const sellerRelease = await store.releaseEscrowByBuyer({
    escrowId: draft.id,
    actorId: sellerId,
  });
  assert.ok(sellerRelease.error);

  // Buyer releases
  const buyerRelease = await store.releaseEscrowByBuyer({
    escrowId: draft.id,
    actorId: buyerId,
  });
  assert.equal(buyerRelease.error, undefined);
  assert.equal(buyerRelease.escrow.status, 'RELEASED');

  const events = await store.getRecentEvents(draft.id, 5);
  assert.equal(events.length, 5);

  const statusMsg = buildStatusMessage(buyerRelease.escrow, events);
  assert.ok(statusMsg.text.includes('&lt;Unlocked&gt;'));
  assert.ok(statusMsg.text.includes('FUNDS_RELEASED'));
});

test('Updating draft terms resets agreement flags', async () => {
  const store = new InMemoryEscrowStore();
  await store.init();
  const chatId = -100999;

  const { escrow } = await store.createOrUpdateDraftEscrow({
    chatId,
    itemDescription: 'MacBook Air M1',
    amountKobo: 45_000_000,
    agreedConditions: ['No screen cracks'],
    actorId: 1,
  });

  await store.recordPartyAgreement({
    escrowId: escrow.id,
    userId: 1,
    role: 'buyer',
  });

  const { escrow: updated, created } = await store.createOrUpdateDraftEscrow({
    chatId,
    itemDescription: 'MacBook Air M1 (256GB)',
    amountKobo: 42_000_000,
    agreedConditions: ['No screen cracks', 'Original charger included'],
    actorId: 2,
  });

  assert.equal(created, false);
  assert.equal(updated.buyerAgreed, false);
  assert.equal(updated.sellerAgreed, false);
});

test('Multimodal dispute mediation: propose verdict and resolve on mutual acceptance', async () => {
  const store = new InMemoryEscrowStore();
  await store.init();

  const { escrow } = await store.createOrUpdateDraftEscrow({
    chatId: -100777,
    itemDescription: 'Sony WH-1000XM5',
    amountKobo: 20_000_000,
    agreedConditions: ['Unopened seal', 'Black color'],
  });
  await store.recordPartyAgreement({ escrowId: escrow.id, userId: 10, role: 'buyer' });
  await store.recordPartyAgreement({ escrowId: escrow.id, userId: 20, role: 'seller' });
  await store.markEscrowFunded({
    escrowId: escrow.id,
    paymentReference: 'ref_123',
    source: 'demo_pay',
  });

  const proposed = await store.proposeDisputeResolution({
    escrowId: escrow.id,
    verdict: 'PARTIAL_REFUND',
    refundPercent: 40,
    reasoning:
      'The box seal appears broken in the photo despite the unopened seal condition, though the headphones appear intact.',
    evidenceUrls: ['tg://file/abc123'],
    actorId: 10,
  });

  assert.equal(proposed.escrow.status, 'DISPUTED');
  assert.equal(proposed.dispute.aiVerdict, 'PARTIAL_REFUND');
  assert.equal(proposed.dispute.refundPercent, 40);

  const verdictCard = buildDisputeVerdictCard(proposed.escrow, proposed.dispute);
  assert.ok(verdictCard.replyMarkup);

  const buyerAccept = await store.acceptDisputeResolution({
    escrowId: escrow.id,
    userId: 10,
  });
  assert.equal(buyerAccept.resolved, false);

  const sellerAccept = await store.acceptDisputeResolution({
    escrowId: escrow.id,
    userId: 20,
  });
  assert.equal(sellerAccept.resolved, true);
  assert.equal(sellerAccept.escrow.status, 'REFUNDED');
});

test('Paystack webhook HMAC-SHA512 signature verification and card formatting', () => {
  const secret = 'sk_test_supersecret';
  const payload = JSON.stringify({ event: 'charge.success', data: { reference: 'tb_1' } });
  const validSig = createHmac('sha512', secret).update(payload, 'utf8').digest('hex');

  assert.equal(verifyPaystackSignature(payload, validSig, secret), true);
  assert.equal(verifyPaystackSignature(payload, 'deadbeef', secret), false);
  assert.equal(verifyPaystackSignature(payload, undefined, secret), false);

  assert.equal(formatMoney(15_000_000, 'NGN'), '₦150,000');
  assert.equal(escapeHtml('<script>&"'), '&lt;script&gt;&amp;&quot;');

  const dummyCard = buildEscrowCard({
    id: '11111111-1111-1111-1111-111111111111',
    chatId: -1,
    status: 'AWAITING_PAYMENT',
    buyerId: 1,
    sellerId: 2,
    buyerAgreed: true,
    sellerAgreed: true,
    itemDescription: 'Camera',
    amountKobo: 500_000,
    currency: 'NGN',
    agreedConditions: ['Works'],
    deliveryDeadline: null,
    trackingNote: null,
    paymentReference: 'ref',
    paymentUrl: 'http://localhost:3000/pay/11111111-1111-1111-1111-111111111111',
    cardMessageId: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  assert.ok(dummyCard.replyMarkup);
});
