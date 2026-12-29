import { InlineKeyboard } from 'grammy';
import type {
  DisputeRecord,
  DisputeVerdict,
  EscrowEventRecord,
  EscrowRecord,
  EscrowStatus,
  UserRecord,
} from '../db/store.js';

export interface CardMessagePayload {
  text: string;
  replyMarkup?: InlineKeyboard;
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function formatMoney(amountKobo: number, currency = 'NGN'): string {
  const major = amountKobo / 100;
  const formatted = major.toLocaleString('en-US', {
    minimumFractionDigits: Number.isInteger(major) ? 0 : 2,
    maximumFractionDigits: 2,
  });
  if (currency.toUpperCase() === 'NGN') {
    return `₦${formatted}`;
  }
  return `${escapeHtml(currency.toUpperCase())} ${formatted}`;
}

export function formatPartyLabel(
  userId: number | null,
  user?: UserRecord | null,
): string {
  if (userId === null) {
    return '<i>Unassigned</i>';
  }
  if (user?.username) {
    return `@${escapeHtml(user.username)}`;
  }
  if (user?.firstName) {
    return escapeHtml(user.firstName);
  }
  return `User <code>${userId}</code>`;
}

const STATUS_BADGE: Record<EscrowStatus, string> = {
  DRAFTING: '📝 DRAFTING',
  AWAITING_AGREEMENT: '🤝 AWAITING AGREEMENT',
  AWAITING_PAYMENT: '💳 AWAITING PAYMENT',
  FUNDED: '🔒 FUNDED (IN ESCROW)',
  IN_DELIVERY: '🚚 IN DELIVERY',
  DISPUTED: '⚖️ DISPUTED',
  RELEASED: '✅ RELEASED TO SELLER',
  REFUNDED: '↩️ REFUNDED',
};

const VERDICT_BADGE: Record<DisputeVerdict, string> = {
  FULL_REFUND: '↩️ FULL REFUND TO BUYER',
  PARTIAL_REFUND: '⚖️ PARTIAL REFUND',
  RELEASE_TO_SELLER: '✅ RELEASE TO SELLER',
};

export function buildEscrowCard(
  escrow: EscrowRecord,
  users?: { buyer?: UserRecord | null; seller?: UserRecord | null },
  dispute?: DisputeRecord | null,
): CardMessagePayload {
  if (escrow.status === 'DISPUTED' && dispute?.aiVerdict) {
    return buildDisputeVerdictCard(escrow, dispute, users);
  }

  const lines: string[] = [
    `<b>🛡️ TrustBot Escrow — ${STATUS_BADGE[escrow.status]}</b>`,
    `<b>ID:</b> <code>${escapeHtml(escrow.id.slice(0, 8))}</code>`,
    '',
    `<b>📦 Item:</b> ${escapeHtml(escrow.itemDescription)}`,
    `<b>💰 Amount:</b> <b>${formatMoney(escrow.amountKobo, escrow.currency)}</b>`,
    `<b>👤 Buyer:</b> ${formatPartyLabel(escrow.buyerId, users?.buyer)} ${escrow.buyerAgreed ? '✅' : '⏳'}`,
    `<b>🏷️ Seller:</b> ${formatPartyLabel(escrow.sellerId, users?.seller)} ${escrow.sellerAgreed ? '✅' : '⏳'}`,
  ];

  if (escrow.deliveryDeadline) {
    lines.push(`<b>⏰ Deadline:</b> ${escapeHtml(escrow.deliveryDeadline)}`);
  }

  if (escrow.trackingNote) {
    lines.push(`<b>🚚 Tracking:</b> ${escapeHtml(escrow.trackingNote)}`);
  }

  if (escrow.agreedConditions.length > 0) {
    lines.push('', '<b>📋 Agreed Conditions:</b>');
    escrow.agreedConditions.forEach((cond, idx) => {
      lines.push(`  ${idx + 1}. ${escapeHtml(cond)}`);
    });
  }

  const keyboard = new InlineKeyboard();
  let hasButtons = false;

  if (
    escrow.status === 'DRAFTING' ||
    escrow.status === 'AWAITING_AGREEMENT'
  ) {
    lines.push(
      '',
      '<i>Both Buyer and Seller must click their respective button below to lock terms and proceed to payment.</i>',
    );
    keyboard
      .text(
        escrow.buyerAgreed ? '✅ Buyer Agreed' : '🤝 Agree as Buyer',
        `agree:buyer:${escrow.id}`,
      )
      .text(
        escrow.sellerAgreed ? '✅ Seller Agreed' : '🏷️ Agree as Seller',
        `agree:seller:${escrow.id}`,
      );
    hasButtons = true;
  } else if (escrow.status === 'AWAITING_PAYMENT') {
    lines.push(
      '',
      '<i>Terms locked! Buyer should complete payment to fund the escrow.</i>',
    );
    if (escrow.paymentUrl) {
      keyboard.url(
        `💳 Pay ${formatMoney(escrow.amountKobo, escrow.currency)}`,
        escrow.paymentUrl,
      );
      hasButtons = true;
    }
  } else if (escrow.status === 'FUNDED') {
    lines.push(
      '',
      '<i>Funds are safely held in escrow. Seller may now ship and provide tracking details.</i>',
    );
    keyboard
      .text('✅ Confirm Delivery & Release', `release:${escrow.id}`)
      .row()
      .text('🚨 Open Dispute', `dispute:${escrow.id}`);
    hasButtons = true;
  } else if (escrow.status === 'IN_DELIVERY') {
    lines.push(
      '',
      '<i>Item is in transit. Buyer: click below once inspected and satisfied, or send photo evidence if there is an issue.</i>',
    );
    keyboard
      .text('✅ Confirm Delivery & Release', `release:${escrow.id}`)
      .row()
      .text('🚨 Open Dispute', `dispute:${escrow.id}`);
    hasButtons = true;
  } else if (escrow.status === 'DISPUTED') {
    lines.push(
      '',
      `<b>Dispute Reason:</b> ${escapeHtml(dispute?.reason ?? 'Under review')}`,
      '<i>Upload photo evidence with a short caption in this chat so TrustBot can evaluate against the agreed conditions.</i>',
    );
  } else if (escrow.status === 'RELEASED') {
    lines.push(
      '',
      '<i>Escrow completed. Funds have been released to the Seller.</i>',
    );
  } else if (escrow.status === 'REFUNDED') {
    lines.push(
      '',
      '<i>Escrow closed. Refund resolution has been finalized.</i>',
    );
  }

  return {
    text: lines.join('\n'),
    ...(hasButtons ? { replyMarkup: keyboard } : {}),
  };
}

export function buildDisputeVerdictCard(
  escrow: EscrowRecord,
  dispute: DisputeRecord,
  users?: { buyer?: UserRecord | null; seller?: UserRecord | null },
): CardMessagePayload {
  const verdict = dispute.aiVerdict ?? 'PARTIAL_REFUND';
  const refundPercent = dispute.refundPercent ?? 0;
  const buyerRefundKobo = Math.round((escrow.amountKobo * refundPercent) / 100);
  const sellerPayoutKobo = escrow.amountKobo - buyerRefundKobo;

  const lines: string[] = [
    `<b>⚖️ TrustBot Dispute Verdict Card</b>`,
    `<b>Escrow:</b> <code>${escapeHtml(escrow.id.slice(0, 8))}</code> — ${escapeHtml(escrow.itemDescription)}`,
    `<b>Verdict:</b> <b>${VERDICT_BADGE[verdict]}</b>`,
    `<b>Split:</b> Buyer Refund ${refundPercent}% (${formatMoney(buyerRefundKobo, escrow.currency)}) · Seller Payout ${100 - refundPercent}% (${formatMoney(sellerPayoutKobo, escrow.currency)})`,
    '',
    `<b>🔍 Reasoning:</b> ${escapeHtml(dispute.aiReasoning ?? 'Evaluated against agreed conditions.')}`,
    '',
    `<b>👤 Buyer (${formatPartyLabel(escrow.buyerId, users?.buyer)}):</b> ${dispute.buyerAccepted ? '✅ Accepted' : '⏳ Pending'}`,
    `<b>🏷️ Seller (${formatPartyLabel(escrow.sellerId, users?.seller)}):</b> ${dispute.sellerAccepted ? '✅ Accepted' : '⏳ Pending'}`,
  ];

  if (dispute.escalatedToHuman) {
    lines.push(
      '',
      '<b>🚨 Escalated to Human Arbiter.</b> Both parties will be contacted by support.',
    );
    return { text: lines.join('\n') };
  }

  if (dispute.resolvedAt) {
    lines.push('', '<i>✅ Both parties accepted. Resolution finalized.</i>');
    return { text: lines.join('\n') };
  }

  const keyboard = new InlineKeyboard()
    .text('✅ Accept Resolution', `dispute_accept:${escrow.id}`)
    .text('⚖️ Escalate to Human', `dispute_escalate:${escrow.id}`);

  return {
    text: lines.join('\n'),
    replyMarkup: keyboard,
  };
}

export function buildStatusMessage(
  escrow: EscrowRecord,
  events: EscrowEventRecord[],
  users?: { buyer?: UserRecord | null; seller?: UserRecord | null },
  dispute?: DisputeRecord | null,
): CardMessagePayload {
  const card = buildEscrowCard(escrow, users, dispute);

  if (events.length === 0) {
    return card;
  }

  const eventLines = events.map((ev) => {
    const ts = ev.createdAt.toISOString().replace('T', ' ').slice(0, 19);
    return `• <code>${ts}Z</code> — <b>${escapeHtml(ev.eventType)}</b>`;
  });

  return {
    text: `${card.text}\n\n<b>📜 Recent Audit Log (last ${events.length}):</b>\n${eventLines.join('\n')}`,
    replyMarkup: card.replyMarkup,
  };
}
