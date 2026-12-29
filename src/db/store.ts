import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool, type PoolClient } from 'pg';

export type EscrowStatus =
  | 'DRAFTING'
  | 'AWAITING_AGREEMENT'
  | 'AWAITING_PAYMENT'
  | 'FUNDED'
  | 'IN_DELIVERY'
  | 'DISPUTED'
  | 'RELEASED'
  | 'REFUNDED';

export type DisputeVerdict =
  | 'FULL_REFUND'
  | 'PARTIAL_REFUND'
  | 'RELEASE_TO_SELLER';

export interface UserRecord {
  telegramUserId: number;
  username: string | null;
  firstName: string | null;
  email: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface EscrowRecord {
  id: string;
  chatId: number;
  status: EscrowStatus;
  buyerId: number | null;
  sellerId: number | null;
  buyerAgreed: boolean;
  sellerAgreed: boolean;
  itemDescription: string;
  amountKobo: number;
  currency: string;
  agreedConditions: string[];
  deliveryDeadline: string | null;
  trackingNote: string | null;
  paymentReference: string | null;
  paymentUrl: string | null;
  cardMessageId: number | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface DisputeRecord {
  id: string;
  escrowId: string;
  openedBy: number | null;
  reason: string;
  evidenceUrls: string[];
  aiVerdict: DisputeVerdict | null;
  refundPercent: number | null;
  aiReasoning: string | null;
  buyerAccepted: boolean;
  sellerAccepted: boolean;
  escalatedToHuman: boolean;
  resolvedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface EscrowEventRecord {
  id: number;
  escrowId: string;
  eventType: string;
  actorId: number | null;
  payload: Record<string, unknown>;
  createdAt: Date;
}

export interface EscrowStore {
  init(): Promise<void>;
  close(): Promise<void>;
  upsertUser(input: {
    telegramUserId: number;
    username?: string | null;
    firstName?: string | null;
    email?: string | null;
  }): Promise<UserRecord>;
  getUser(telegramUserId: number): Promise<UserRecord | null>;
  findUserByUsername(username: string): Promise<UserRecord | null>;
  getActiveEscrowByChat(chatId: number): Promise<EscrowRecord | null>;
  getLatestEscrowByChat(chatId: number): Promise<EscrowRecord | null>;
  getEscrowById(escrowId: string): Promise<EscrowRecord | null>;
  getEscrowByPaymentRef(paymentReference: string): Promise<EscrowRecord | null>;
  createOrUpdateDraftEscrow(input: {
    chatId: number;
    itemDescription: string;
    amountKobo: number;
    currency?: string;
    agreedConditions: string[];
    deliveryDeadline?: string | null;
    buyerId?: number | null;
    sellerId?: number | null;
    actorId?: number | null;
  }): Promise<{ escrow: EscrowRecord; created: boolean }>;
  recordPartyAgreement(input: {
    escrowId: string;
    userId: number;
    role: 'buyer' | 'seller';
  }): Promise<{
    escrow: EscrowRecord;
    transitionedToPayment: boolean;
    error?: string;
  }>;
  setPaymentLink(input: {
    escrowId: string;
    paymentReference: string;
    paymentUrl: string;
    actorId?: number | null;
  }): Promise<EscrowRecord>;
  markEscrowFunded(input: {
    escrowId: string;
    paymentReference: string;
    actorId?: number | null;
    source: 'paystack_webhook' | 'mock_checkout' | 'demo_pay';
  }): Promise<{ escrow: EscrowRecord; alreadyFunded: boolean }>;
  markAsShipped(input: {
    escrowId: string;
    trackingNote: string;
    actorId?: number | null;
  }): Promise<EscrowRecord>;
  releaseEscrowByBuyer(input: {
    escrowId: string;
    actorId: number;
  }): Promise<{ escrow: EscrowRecord; error?: string }>;
  openDispute(input: {
    escrowId: string;
    openedBy: number | null;
    reason: string;
    evidenceUrls?: string[];
  }): Promise<{ escrow: EscrowRecord; dispute: DisputeRecord }>;
  getActiveDispute(escrowId: string): Promise<DisputeRecord | null>;
  proposeDisputeResolution(input: {
    escrowId: string;
    verdict: DisputeVerdict;
    refundPercent: number;
    reasoning: string;
    evidenceUrls?: string[];
    actorId?: number | null;
  }): Promise<{ escrow: EscrowRecord; dispute: DisputeRecord }>;
  acceptDisputeResolution(input: {
    escrowId: string;
    userId: number;
  }): Promise<{
    escrow: EscrowRecord;
    dispute: DisputeRecord;
    resolved: boolean;
    error?: string;
  }>;
  escalateDisputeToHuman(input: {
    escrowId: string;
    userId: number;
  }): Promise<{
    escrow: EscrowRecord;
    dispute: DisputeRecord;
    error?: string;
  }>;
  setCardMessageId(escrowId: string, messageId: number): Promise<void>;
  resetChatEscrows(chatId: number): Promise<number>;
  logEvent(input: {
    escrowId: string;
    eventType: string;
    actorId?: number | null;
    payload?: Record<string, unknown>;
  }): Promise<EscrowEventRecord>;
  getRecentEvents(
    escrowId: string,
    limit?: number,
  ): Promise<EscrowEventRecord[]>;
}

const TERMINAL_STATUSES = new Set<EscrowStatus>(['RELEASED', 'REFUNDED']);

export function isTerminalStatus(status: EscrowStatus): boolean {
  return TERMINAL_STATUSES.has(status);
}

/**
 * Guards every escrow state transition so neither LLM output nor out-of-order
 * callbacks can bypass the required escrow lifecycle.
 */
export function assertValidTransition(
  from: EscrowStatus,
  to: EscrowStatus,
): void {
  const allowed: Record<EscrowStatus, EscrowStatus[]> = {
    DRAFTING: ['AWAITING_AGREEMENT', 'AWAITING_PAYMENT'],
    AWAITING_AGREEMENT: ['DRAFTING', 'AWAITING_AGREEMENT', 'AWAITING_PAYMENT'],
    AWAITING_PAYMENT: ['FUNDED'],
    FUNDED: ['IN_DELIVERY', 'RELEASED', 'DISPUTED'],
    IN_DELIVERY: ['RELEASED', 'DISPUTED'],
    DISPUTED: ['RELEASED', 'REFUNDED'],
    RELEASED: [],
    REFUNDED: [],
  };

  if (!allowed[from].includes(to)) {
    throw new Error(`Illegal escrow state transition: ${from} -> ${to}`);
  }
}

function normalizeConditions(conditions: string[]): string[] {
  return conditions
    .map((c) => c.trim())
    .filter((c) => c.length > 0);
}

function mergeUrls(existing: string[], incoming?: string[]): string[] {
  if (!incoming || incoming.length === 0) return existing;
  const set = new Set(existing);
  for (const url of incoming) {
    const clean = url.trim();
    if (clean) set.add(clean);
  }
  return Array.from(set);
}

// ============================================================================
// In-Memory Store (USE_MOCK_DB=true)
// ============================================================================

export class InMemoryEscrowStore implements EscrowStore {
  private users = new Map<number, UserRecord>();
  private escrows = new Map<string, EscrowRecord>();
  private disputes = new Map<string, DisputeRecord[]>();
  private events = new Map<string, EscrowEventRecord[]>();
  private eventSeq = 1;

  async init(): Promise<void> {
    // No external initialization needed for in-memory mode.
  }

  async close(): Promise<void> {
    // No connections to close.
  }

  async upsertUser(input: {
    telegramUserId: number;
    username?: string | null;
    firstName?: string | null;
    email?: string | null;
  }): Promise<UserRecord> {
    const existing = this.users.get(input.telegramUserId);
    const now = new Date();
    const record: UserRecord = {
      telegramUserId: input.telegramUserId,
      username:
        input.username !== undefined
          ? input.username
          : (existing?.username ?? null),
      firstName:
        input.firstName !== undefined
          ? input.firstName
          : (existing?.firstName ?? null),
      email: input.email !== undefined ? input.email : (existing?.email ?? null),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    this.users.set(input.telegramUserId, record);
    return { ...record };
  }

  async getUser(telegramUserId: number): Promise<UserRecord | null> {
    const found = this.users.get(telegramUserId);
    return found ? { ...found } : null;
  }

  async findUserByUsername(username: string): Promise<UserRecord | null> {
    const clean = username.replace(/^@/, '').trim().toLowerCase();
    if (!clean) return null;
    for (const user of this.users.values()) {
      if (user.username && user.username.toLowerCase() === clean) {
        return { ...user };
      }
    }
    return null;
  }

  async getActiveEscrowByChat(chatId: number): Promise<EscrowRecord | null> {
    const candidates = Array.from(this.escrows.values())
      .filter((e) => e.chatId === chatId && !isTerminalStatus(e.status))
      .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
    return candidates[0] ? this.cloneEscrow(candidates[0]) : null;
  }

  async getLatestEscrowByChat(chatId: number): Promise<EscrowRecord | null> {
    const candidates = Array.from(this.escrows.values())
      .filter((e) => e.chatId === chatId)
      .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
    return candidates[0] ? this.cloneEscrow(candidates[0]) : null;
  }

  async getEscrowById(escrowId: string): Promise<EscrowRecord | null> {
    const found = this.escrows.get(escrowId);
    return found ? this.cloneEscrow(found) : null;
  }

  async getEscrowByPaymentRef(
    paymentReference: string,
  ): Promise<EscrowRecord | null> {
    for (const escrow of this.escrows.values()) {
      if (escrow.paymentReference === paymentReference) {
        return this.cloneEscrow(escrow);
      }
    }
    return null;
  }

  async createOrUpdateDraftEscrow(input: {
    chatId: number;
    itemDescription: string;
    amountKobo: number;
    currency?: string;
    agreedConditions: string[];
    deliveryDeadline?: string | null;
    buyerId?: number | null;
    sellerId?: number | null;
    actorId?: number | null;
  }): Promise<{ escrow: EscrowRecord; created: boolean }> {
    const existing = await this.getActiveEscrowByChat(input.chatId);
    const now = new Date();
    const conditions = normalizeConditions(input.agreedConditions);
    const currency = (input.currency ?? 'NGN').toUpperCase();

    if (existing) {
      if (
        existing.status !== 'DRAFTING' &&
        existing.status !== 'AWAITING_AGREEMENT'
      ) {
        throw new Error(
          `Cannot modify escrow terms while status is ${existing.status}.`,
        );
      }

      // Security guardrail: whenever terms are edited during drafting, reset
      // both agreement flags so neither party is bound to modified terms.
      const updated: EscrowRecord = {
        ...existing,
        status: 'AWAITING_AGREEMENT',
        itemDescription: input.itemDescription.trim(),
        amountKobo: Math.round(input.amountKobo),
        currency,
        agreedConditions: conditions,
        deliveryDeadline:
          input.deliveryDeadline !== undefined
            ? input.deliveryDeadline
            : existing.deliveryDeadline,
        buyerId: input.buyerId !== undefined ? input.buyerId : existing.buyerId,
        sellerId:
          input.sellerId !== undefined ? input.sellerId : existing.sellerId,
        buyerAgreed: false,
        sellerAgreed: false,
        updatedAt: now,
      };
      this.escrows.set(updated.id, updated);
      await this.logEvent({
        escrowId: updated.id,
        eventType: 'ESCROW_TERMS_UPDATED',
        actorId: input.actorId ?? null,
        payload: {
          itemDescription: updated.itemDescription,
          amountKobo: updated.amountKobo,
          currency: updated.currency,
          agreedConditions: updated.agreedConditions,
        },
      });
      return { escrow: this.cloneEscrow(updated), created: false };
    }

    const created: EscrowRecord = {
      id: randomUUID(),
      chatId: input.chatId,
      status: 'AWAITING_AGREEMENT',
      buyerId: input.buyerId ?? null,
      sellerId: input.sellerId ?? null,
      buyerAgreed: false,
      sellerAgreed: false,
      itemDescription: input.itemDescription.trim(),
      amountKobo: Math.round(input.amountKobo),
      currency,
      agreedConditions: conditions,
      deliveryDeadline: input.deliveryDeadline ?? null,
      trackingNote: null,
      paymentReference: null,
      paymentUrl: null,
      cardMessageId: null,
      createdAt: now,
      updatedAt: now,
    };
    this.escrows.set(created.id, created);
    await this.logEvent({
      escrowId: created.id,
      eventType: 'ESCROW_CREATED',
      actorId: input.actorId ?? null,
      payload: {
        itemDescription: created.itemDescription,
        amountKobo: created.amountKobo,
        currency: created.currency,
      },
    });
    return { escrow: this.cloneEscrow(created), created: true };
  }

  async recordPartyAgreement(input: {
    escrowId: string;
    userId: number;
    role: 'buyer' | 'seller';
  }): Promise<{
    escrow: EscrowRecord;
    transitionedToPayment: boolean;
    error?: string;
  }> {
    const escrow = this.escrows.get(input.escrowId);
    if (!escrow) {
      throw new Error(`Escrow ${input.escrowId} not found`);
    }
    if (
      escrow.status !== 'DRAFTING' &&
      escrow.status !== 'AWAITING_AGREEMENT'
    ) {
      return {
        escrow: this.cloneEscrow(escrow),
        transitionedToPayment: false,
        error: `Escrow is already in ${escrow.status} state.`,
      };
    }

    if (input.role === 'buyer') {
      if (escrow.sellerId === input.userId) {
        return {
          escrow: this.cloneEscrow(escrow),
          transitionedToPayment: false,
          error: 'You are already the Seller on this escrow.',
        };
      }
      if (escrow.buyerId !== null && escrow.buyerId !== input.userId) {
        return {
          escrow: this.cloneEscrow(escrow),
          transitionedToPayment: false,
          error: 'Only the designated Buyer can click Agree as Buyer.',
        };
      }
      escrow.buyerId = input.userId;
      escrow.buyerAgreed = true;
    } else {
      if (escrow.buyerId === input.userId) {
        return {
          escrow: this.cloneEscrow(escrow),
          transitionedToPayment: false,
          error: 'You are already the Buyer on this escrow.',
        };
      }
      if (escrow.sellerId !== null && escrow.sellerId !== input.userId) {
        return {
          escrow: this.cloneEscrow(escrow),
          transitionedToPayment: false,
          error: 'Only the designated Seller can click Agree as Seller.',
        };
      }
      escrow.sellerId = input.userId;
      escrow.sellerAgreed = true;
    }

    escrow.updatedAt = new Date();
    await this.logEvent({
      escrowId: escrow.id,
      eventType:
        input.role === 'buyer' ? 'BUYER_AGREED' : 'SELLER_AGREED',
      actorId: input.userId,
      payload: { role: input.role },
    });

    let transitionedToPayment = false;
    if (escrow.buyerAgreed && escrow.sellerAgreed) {
      assertValidTransition(escrow.status, 'AWAITING_PAYMENT');
      escrow.status = 'AWAITING_PAYMENT';
      transitionedToPayment = true;
      await this.logEvent({
        escrowId: escrow.id,
        eventType: 'AGREEMENT_COMPLETED',
        actorId: input.userId,
        payload: { buyerId: escrow.buyerId, sellerId: escrow.sellerId },
      });
    } else {
      escrow.status = 'AWAITING_AGREEMENT';
    }

    return {
      escrow: this.cloneEscrow(escrow),
      transitionedToPayment,
    };
  }

  async setPaymentLink(input: {
    escrowId: string;
    paymentReference: string;
    paymentUrl: string;
    actorId?: number | null;
  }): Promise<EscrowRecord> {
    const escrow = this.escrows.get(input.escrowId);
    if (!escrow) throw new Error(`Escrow ${input.escrowId} not found`);
    if (escrow.status !== 'AWAITING_PAYMENT') {
      throw new Error(
        `Payment link can only be generated in AWAITING_PAYMENT state (current: ${escrow.status})`,
      );
    }

    escrow.paymentReference = input.paymentReference;
    escrow.paymentUrl = input.paymentUrl;
    escrow.updatedAt = new Date();

    await this.logEvent({
      escrowId: escrow.id,
      eventType: 'PAYMENT_LINK_GENERATED',
      actorId: input.actorId ?? null,
      payload: {
        paymentReference: input.paymentReference,
        paymentUrl: input.paymentUrl,
      },
    });
    return this.cloneEscrow(escrow);
  }

  async markEscrowFunded(input: {
    escrowId: string;
    paymentReference: string;
    actorId?: number | null;
    source: 'paystack_webhook' | 'mock_checkout' | 'demo_pay';
  }): Promise<{ escrow: EscrowRecord; alreadyFunded: boolean }> {
    const escrow = this.escrows.get(input.escrowId);
    if (!escrow) throw new Error(`Escrow ${input.escrowId} not found`);

    if (
      escrow.status === 'FUNDED' ||
      escrow.status === 'IN_DELIVERY' ||
      escrow.status === 'DISPUTED' ||
      escrow.status === 'RELEASED' ||
      escrow.status === 'REFUNDED'
    ) {
      return { escrow: this.cloneEscrow(escrow), alreadyFunded: true };
    }

    assertValidTransition(escrow.status, 'FUNDED');
    escrow.status = 'FUNDED';
    escrow.paymentReference = input.paymentReference;
    escrow.updatedAt = new Date();

    await this.logEvent({
      escrowId: escrow.id,
      eventType: 'ESCROW_FUNDED',
      actorId: input.actorId ?? null,
      payload: {
        paymentReference: input.paymentReference,
        source: input.source,
        amountKobo: escrow.amountKobo,
      },
    });
    return { escrow: this.cloneEscrow(escrow), alreadyFunded: false };
  }

  async markAsShipped(input: {
    escrowId: string;
    trackingNote: string;
    actorId?: number | null;
  }): Promise<EscrowRecord> {
    const escrow = this.escrows.get(input.escrowId);
    if (!escrow) throw new Error(`Escrow ${input.escrowId} not found`);
    assertValidTransition(escrow.status, 'IN_DELIVERY');

    escrow.status = 'IN_DELIVERY';
    escrow.trackingNote = input.trackingNote.trim();
    escrow.updatedAt = new Date();

    await this.logEvent({
      escrowId: escrow.id,
      eventType: 'MARKED_IN_DELIVERY',
      actorId: input.actorId ?? null,
      payload: { trackingNote: escrow.trackingNote },
    });
    return this.cloneEscrow(escrow);
  }

  async releaseEscrowByBuyer(input: {
    escrowId: string;
    actorId: number;
  }): Promise<{ escrow: EscrowRecord; error?: string }> {
    const escrow = this.escrows.get(input.escrowId);
    if (!escrow) throw new Error(`Escrow ${input.escrowId} not found`);

    // Security guardrail: ONLY the Buyer can release funds directly.
    if (escrow.buyerId !== input.actorId) {
      return {
        escrow: this.cloneEscrow(escrow),
        error: 'Only the Buyer can confirm delivery and release escrow funds.',
      };
    }

    if (escrow.status !== 'FUNDED' && escrow.status !== 'IN_DELIVERY') {
      return {
        escrow: this.cloneEscrow(escrow),
        error: `Cannot release funds while escrow is in ${escrow.status} state.`,
      };
    }

    assertValidTransition(escrow.status, 'RELEASED');
    escrow.status = 'RELEASED';
    escrow.updatedAt = new Date();

    await this.logEvent({
      escrowId: escrow.id,
      eventType: 'FUNDS_RELEASED',
      actorId: input.actorId,
      payload: { releasedBy: 'buyer', amountKobo: escrow.amountKobo },
    });
    return { escrow: this.cloneEscrow(escrow) };
  }

  async openDispute(input: {
    escrowId: string;
    openedBy: number | null;
    reason: string;
    evidenceUrls?: string[];
  }): Promise<{ escrow: EscrowRecord; dispute: DisputeRecord }> {
    const escrow = this.escrows.get(input.escrowId);
    if (!escrow) throw new Error(`Escrow ${input.escrowId} not found`);

    if (escrow.status !== 'DISPUTED') {
      assertValidTransition(escrow.status, 'DISPUTED');
      escrow.status = 'DISPUTED';
      escrow.updatedAt = new Date();
    }

    const list = this.disputes.get(escrow.id) ?? [];
    const active = list.find((d) => d.resolvedAt === null);
    const now = new Date();

    if (active) {
      active.reason = input.reason.trim() || active.reason;
      active.evidenceUrls = mergeUrls(active.evidenceUrls, input.evidenceUrls);
      active.updatedAt = now;
      await this.logEvent({
        escrowId: escrow.id,
        eventType: 'DISPUTE_EVIDENCE_ADDED',
        actorId: input.openedBy,
        payload: { reason: active.reason, evidenceCount: active.evidenceUrls.length },
      });
      return { escrow: this.cloneEscrow(escrow), dispute: { ...active } };
    }

    const dispute: DisputeRecord = {
      id: randomUUID(),
      escrowId: escrow.id,
      openedBy: input.openedBy,
      reason: input.reason.trim(),
      evidenceUrls: mergeUrls([], input.evidenceUrls),
      aiVerdict: null,
      refundPercent: null,
      aiReasoning: null,
      buyerAccepted: false,
      sellerAccepted: false,
      escalatedToHuman: false,
      resolvedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    list.push(dispute);
    this.disputes.set(escrow.id, list);

    await this.logEvent({
      escrowId: escrow.id,
      eventType: 'DISPUTE_OPENED',
      actorId: input.openedBy,
      payload: { disputeId: dispute.id, reason: dispute.reason },
    });

    return { escrow: this.cloneEscrow(escrow), dispute: { ...dispute } };
  }

  async getActiveDispute(escrowId: string): Promise<DisputeRecord | null> {
    const list = this.disputes.get(escrowId) ?? [];
    const latest = [...list]
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];
    return latest ? { ...latest, evidenceUrls: [...latest.evidenceUrls] } : null;
  }

  async proposeDisputeResolution(input: {
    escrowId: string;
    verdict: DisputeVerdict;
    refundPercent: number;
    reasoning: string;
    evidenceUrls?: string[];
    actorId?: number | null;
  }): Promise<{ escrow: EscrowRecord; dispute: DisputeRecord }> {
    const opened = await this.openDispute({
      escrowId: input.escrowId,
      openedBy: input.actorId ?? null,
      reason: 'Dispute evidence submitted for AI mediation',
      evidenceUrls: input.evidenceUrls,
    });

    const list = this.disputes.get(input.escrowId) ?? [];
    const dispute = list.find((d) => d.id === opened.dispute.id)!;
    dispute.aiVerdict = input.verdict;
    dispute.refundPercent = Math.max(0, Math.min(100, Math.round(input.refundPercent)));
    dispute.aiReasoning = input.reasoning.trim();
    dispute.buyerAccepted = false;
    dispute.sellerAccepted = false;
    dispute.escalatedToHuman = false;
    dispute.updatedAt = new Date();

    await this.logEvent({
      escrowId: input.escrowId,
      eventType: 'AI_VERDICT_PROPOSED',
      actorId: input.actorId ?? null,
      payload: {
        verdict: dispute.aiVerdict,
        refundPercent: dispute.refundPercent,
      },
    });

    return {
      escrow: this.cloneEscrow(this.escrows.get(input.escrowId)!),
      dispute: { ...dispute, evidenceUrls: [...dispute.evidenceUrls] },
    };
  }

  async acceptDisputeResolution(input: {
    escrowId: string;
    userId: number;
  }): Promise<{
    escrow: EscrowRecord;
    dispute: DisputeRecord;
    resolved: boolean;
    error?: string;
  }> {
    const escrow = this.escrows.get(input.escrowId);
    if (!escrow) throw new Error(`Escrow ${input.escrowId} not found`);

    const list = this.disputes.get(input.escrowId) ?? [];
    const dispute = list.find((d) => d.resolvedAt === null);
    if (!dispute || !dispute.aiVerdict) {
      return {
        escrow: this.cloneEscrow(escrow),
        dispute: dispute ?? {
          id: '',
          escrowId: escrow.id,
          openedBy: null,
          reason: '',
          evidenceUrls: [],
          aiVerdict: null,
          refundPercent: null,
          aiReasoning: null,
          buyerAccepted: false,
          sellerAccepted: false,
          escalatedToHuman: false,
          resolvedAt: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        resolved: false,
        error: 'No active AI dispute verdict to accept.',
      };
    }

    if (escrow.buyerId === input.userId) {
      dispute.buyerAccepted = true;
    } else if (escrow.sellerId === input.userId) {
      dispute.sellerAccepted = true;
    } else {
      return {
        escrow: this.cloneEscrow(escrow),
        dispute: { ...dispute },
        resolved: false,
        error: 'Only the Buyer or Seller can accept this resolution.',
      };
    }

    dispute.updatedAt = new Date();
    await this.logEvent({
      escrowId: escrow.id,
      eventType: 'RESOLUTION_ACCEPTED_BY_PARTY',
      actorId: input.userId,
      payload: {
        buyerAccepted: dispute.buyerAccepted,
        sellerAccepted: dispute.sellerAccepted,
      },
    });

    if (dispute.buyerAccepted && dispute.sellerAccepted) {
      const targetStatus: EscrowStatus =
        dispute.aiVerdict === 'RELEASE_TO_SELLER' ? 'RELEASED' : 'REFUNDED';
      assertValidTransition(escrow.status, targetStatus);
      escrow.status = targetStatus;
      escrow.updatedAt = new Date();
      dispute.resolvedAt = new Date();

      await this.logEvent({
        escrowId: escrow.id,
        eventType: 'DISPUTE_RESOLVED',
        actorId: input.userId,
        payload: {
          verdict: dispute.aiVerdict,
          refundPercent: dispute.refundPercent,
          finalStatus: targetStatus,
        },
      });

      return {
        escrow: this.cloneEscrow(escrow),
        dispute: { ...dispute },
        resolved: true,
      };
    }

    return {
      escrow: this.cloneEscrow(escrow),
      dispute: { ...dispute },
      resolved: false,
    };
  }

  async escalateDisputeToHuman(input: {
    escrowId: string;
    userId: number;
  }): Promise<{
    escrow: EscrowRecord;
    dispute: DisputeRecord;
    error?: string;
  }> {
    const escrow = this.escrows.get(input.escrowId);
    if (!escrow) throw new Error(`Escrow ${input.escrowId} not found`);
    const list = this.disputes.get(input.escrowId) ?? [];
    const dispute = list.find((d) => d.resolvedAt === null);
    if (!dispute) {
      throw new Error('No active dispute found to escalate.');
    }

    if (escrow.buyerId !== input.userId && escrow.sellerId !== input.userId) {
      return {
        escrow: this.cloneEscrow(escrow),
        dispute: { ...dispute },
        error: 'Only the Buyer or Seller can escalate this dispute.',
      };
    }

    dispute.escalatedToHuman = true;
    dispute.updatedAt = new Date();

    await this.logEvent({
      escrowId: escrow.id,
      eventType: 'DISPUTE_ESCALATED_TO_HUMAN',
      actorId: input.userId,
      payload: { disputeId: dispute.id },
    });

    return {
      escrow: this.cloneEscrow(escrow),
      dispute: { ...dispute },
    };
  }

  async setCardMessageId(escrowId: string, messageId: number): Promise<void> {
    const escrow = this.escrows.get(escrowId);
    if (escrow) {
      escrow.cardMessageId = messageId;
    }
  }

  async resetChatEscrows(chatId: number): Promise<number> {
    let removed = 0;
    for (const [id, escrow] of this.escrows.entries()) {
      if (escrow.chatId === chatId) {
        this.escrows.delete(id);
        this.disputes.delete(id);
        this.events.delete(id);
        removed += 1;
      }
    }
    return removed;
  }

  async logEvent(input: {
    escrowId: string;
    eventType: string;
    actorId?: number | null;
    payload?: Record<string, unknown>;
  }): Promise<EscrowEventRecord> {
    const record: EscrowEventRecord = {
      id: this.eventSeq++,
      escrowId: input.escrowId,
      eventType: input.eventType,
      actorId: input.actorId ?? null,
      payload: input.payload ?? {},
      createdAt: new Date(),
    };
    const list = this.events.get(input.escrowId) ?? [];
    list.push(record);
    this.events.set(input.escrowId, list);
    return { ...record };
  }

  async getRecentEvents(
    escrowId: string,
    limit = 5,
  ): Promise<EscrowEventRecord[]> {
    const list = this.events.get(escrowId) ?? [];
    return [...list]
      .sort((a, b) => b.id - a.id)
      .slice(0, limit)
      .map((e) => ({ ...e }));
  }

  private cloneEscrow(escrow: EscrowRecord): EscrowRecord {
    return {
      ...escrow,
      agreedConditions: [...escrow.agreedConditions],
    };
  }
}

// ============================================================================
// PostgreSQL Store (Supabase / pg)
// ============================================================================

function mapUserRow(row: Record<string, unknown>): UserRecord {
  return {
    telegramUserId: Number(row.telegram_user_id),
    username: (row.username as string | null) ?? null,
    firstName: (row.first_name as string | null) ?? null,
    email: (row.email as string | null) ?? null,
    createdAt: new Date(row.created_at as string),
    updatedAt: new Date(row.updated_at as string),
  };
}

function mapEscrowRow(row: Record<string, unknown>): EscrowRecord {
  return {
    id: String(row.id),
    chatId: Number(row.chat_id),
    status: row.status as EscrowStatus,
    buyerId: row.buyer_id !== null ? Number(row.buyer_id) : null,
    sellerId: row.seller_id !== null ? Number(row.seller_id) : null,
    buyerAgreed: Boolean(row.buyer_agreed),
    sellerAgreed: Boolean(row.seller_agreed),
    itemDescription: String(row.item_description),
    amountKobo: Number(row.amount_kobo),
    currency: String(row.currency),
    agreedConditions: Array.isArray(row.agreed_conditions)
      ? row.agreed_conditions.map(String)
      : [],
    deliveryDeadline: (row.delivery_deadline as string | null) ?? null,
    trackingNote: (row.tracking_note as string | null) ?? null,
    paymentReference: (row.payment_reference as string | null) ?? null,
    paymentUrl: (row.payment_url as string | null) ?? null,
    cardMessageId:
      row.card_message_id !== null ? Number(row.card_message_id) : null,
    createdAt: new Date(row.created_at as string),
    updatedAt: new Date(row.updated_at as string),
  };
}

function mapDisputeRow(row: Record<string, unknown>): DisputeRecord {
  return {
    id: String(row.id),
    escrowId: String(row.escrow_id),
    openedBy: row.opened_by !== null ? Number(row.opened_by) : null,
    reason: String(row.reason),
    evidenceUrls: Array.isArray(row.evidence_urls)
      ? row.evidence_urls.map(String)
      : [],
    aiVerdict: (row.ai_verdict as DisputeVerdict | null) ?? null,
    refundPercent:
      row.refund_percent !== null ? Number(row.refund_percent) : null,
    aiReasoning: (row.ai_reasoning as string | null) ?? null,
    buyerAccepted: Boolean(row.buyer_accepted),
    sellerAccepted: Boolean(row.seller_accepted),
    escalatedToHuman: Boolean(row.escalated_to_human),
    resolvedAt: row.resolved_at ? new Date(row.resolved_at as string) : null,
    createdAt: new Date(row.created_at as string),
    updatedAt: new Date(row.updated_at as string),
  };
}

function mapEventRow(row: Record<string, unknown>): EscrowEventRecord {
  return {
    id: Number(row.id),
    escrowId: String(row.escrow_id),
    eventType: String(row.event_type),
    actorId: row.actor_id !== null ? Number(row.actor_id) : null,
    payload:
      row.payload && typeof row.payload === 'object'
        ? (row.payload as Record<string, unknown>)
        : {},
    createdAt: new Date(row.created_at as string),
  };
}

export class PostgresEscrowStore implements EscrowStore {
  private pool: Pool;

  constructor(databaseUrl: string) {
    this.pool = new Pool({
      connectionString: databaseUrl,
      ssl: databaseUrl.includes('localhost')
        ? false
        : { rejectUnauthorized: false },
    });
  }

  async init(): Promise<void> {
    const __dirname = dirname(fileURLToPath(import.meta.url));
    const schemaPath = resolve(__dirname, 'schema.sql');
    const sql = await readFile(schemaPath, 'utf8');
    await this.pool.query(sql);
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  async upsertUser(input: {
    telegramUserId: number;
    username?: string | null;
    firstName?: string | null;
    email?: string | null;
  }): Promise<UserRecord> {
    const res = await this.pool.query(
      `INSERT INTO users (telegram_user_id, username, first_name, email)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (telegram_user_id) DO UPDATE SET
         username = COALESCE(EXCLUDED.username, users.username),
         first_name = COALESCE(EXCLUDED.first_name, users.first_name),
         email = COALESCE(EXCLUDED.email, users.email),
         updated_at = NOW()
       RETURNING *`,
      [
        input.telegramUserId,
        input.username ?? null,
        input.firstName ?? null,
        input.email ?? null,
      ],
    );
    return mapUserRow(res.rows[0]);
  }

  async getUser(telegramUserId: number): Promise<UserRecord | null> {
    const res = await this.pool.query(
      `SELECT * FROM users WHERE telegram_user_id = $1`,
      [telegramUserId],
    );
    return res.rows[0] ? mapUserRow(res.rows[0]) : null;
  }

  async findUserByUsername(username: string): Promise<UserRecord | null> {
    const clean = username.replace(/^@/, '').trim().toLowerCase();
    if (!clean) return null;
    const res = await this.pool.query(
      `SELECT * FROM users WHERE LOWER(username) = $1 LIMIT 1`,
      [clean],
    );
    return res.rows[0] ? mapUserRow(res.rows[0]) : null;
  }

  async getActiveEscrowByChat(chatId: number): Promise<EscrowRecord | null> {
    const res = await this.pool.query(
      `SELECT * FROM escrows
       WHERE chat_id = $1 AND status NOT IN ('RELEASED', 'REFUNDED')
       ORDER BY updated_at DESC
       LIMIT 1`,
      [chatId],
    );
    return res.rows[0] ? mapEscrowRow(res.rows[0]) : null;
  }

  async getLatestEscrowByChat(chatId: number): Promise<EscrowRecord | null> {
    const res = await this.pool.query(
      `SELECT * FROM escrows
       WHERE chat_id = $1
       ORDER BY updated_at DESC
       LIMIT 1`,
      [chatId],
    );
    return res.rows[0] ? mapEscrowRow(res.rows[0]) : null;
  }

  async getEscrowById(escrowId: string): Promise<EscrowRecord | null> {
    const res = await this.pool.query(`SELECT * FROM escrows WHERE id = $1`, [
      escrowId,
    ]);
    return res.rows[0] ? mapEscrowRow(res.rows[0]) : null;
  }

  async getEscrowByPaymentRef(
    paymentReference: string,
  ): Promise<EscrowRecord | null> {
    const res = await this.pool.query(
      `SELECT * FROM escrows WHERE payment_reference = $1 LIMIT 1`,
      [paymentReference],
    );
    return res.rows[0] ? mapEscrowRow(res.rows[0]) : null;
  }

  async createOrUpdateDraftEscrow(input: {
    chatId: number;
    itemDescription: string;
    amountKobo: number;
    currency?: string;
    agreedConditions: string[];
    deliveryDeadline?: string | null;
    buyerId?: number | null;
    sellerId?: number | null;
    actorId?: number | null;
  }): Promise<{ escrow: EscrowRecord; created: boolean }> {
    const conditions = normalizeConditions(input.agreedConditions);
    const currency = (input.currency ?? 'NGN').toUpperCase();
    const amountKobo = Math.round(input.amountKobo);

    return this.withTransaction(async (client) => {
      const existingRes = await client.query(
        `SELECT * FROM escrows
         WHERE chat_id = $1 AND status NOT IN ('RELEASED', 'REFUNDED')
         ORDER BY updated_at DESC
         LIMIT 1
         FOR UPDATE`,
        [input.chatId],
      );

      if (existingRes.rows[0]) {
        const existing = mapEscrowRow(existingRes.rows[0]);
        if (
          existing.status !== 'DRAFTING' &&
          existing.status !== 'AWAITING_AGREEMENT'
        ) {
          throw new Error(
            `Cannot modify escrow terms while status is ${existing.status}.`,
          );
        }

        // Security guardrail: resetting both agreement flags prevents silent term tampering.
        const updatedRes = await client.query(
          `UPDATE escrows
           SET status = 'AWAITING_AGREEMENT',
               item_description = $2,
               amount_kobo = $3,
               currency = $4,
               agreed_conditions = $5::jsonb,
               delivery_deadline = COALESCE($6, delivery_deadline),
               buyer_id = COALESCE($7, buyer_id),
               seller_id = COALESCE($8, seller_id),
               buyer_agreed = FALSE,
               seller_agreed = FALSE,
               updated_at = NOW()
           WHERE id = $1
           RETURNING *`,
          [
            existing.id,
            input.itemDescription.trim(),
            amountKobo,
            currency,
            JSON.stringify(conditions),
            input.deliveryDeadline ?? null,
            input.buyerId ?? null,
            input.sellerId ?? null,
          ],
        );
        const updated = mapEscrowRow(updatedRes.rows[0]);
        await this.insertEvent(client, {
          escrowId: updated.id,
          eventType: 'ESCROW_TERMS_UPDATED',
          actorId: input.actorId ?? null,
          payload: {
            itemDescription: updated.itemDescription,
            amountKobo: updated.amountKobo,
            currency: updated.currency,
            agreedConditions: updated.agreedConditions,
          },
        });
        return { escrow: updated, created: false };
      }

      const createdRes = await client.query(
        `INSERT INTO escrows (
           chat_id, status, buyer_id, seller_id,
           item_description, amount_kobo, currency,
           agreed_conditions, delivery_deadline
         )
         VALUES ($1, 'AWAITING_AGREEMENT', $2, $3, $4, $5, $6, $7::jsonb, $8)
         RETURNING *`,
        [
          input.chatId,
          input.buyerId ?? null,
          input.sellerId ?? null,
          input.itemDescription.trim(),
          amountKobo,
          currency,
          JSON.stringify(conditions),
          input.deliveryDeadline ?? null,
        ],
      );
      const created = mapEscrowRow(createdRes.rows[0]);
      await this.insertEvent(client, {
        escrowId: created.id,
        eventType: 'ESCROW_CREATED',
        actorId: input.actorId ?? null,
        payload: {
          itemDescription: created.itemDescription,
          amountKobo: created.amountKobo,
          currency: created.currency,
        },
      });
      return { escrow: created, created: true };
    });
  }

  async recordPartyAgreement(input: {
    escrowId: string;
    userId: number;
    role: 'buyer' | 'seller';
  }): Promise<{
    escrow: EscrowRecord;
    transitionedToPayment: boolean;
    error?: string;
  }> {
    return this.withTransaction(async (client) => {
      const res = await client.query(
        `SELECT * FROM escrows WHERE id = $1 FOR UPDATE`,
        [input.escrowId],
      );
      if (!res.rows[0]) {
        throw new Error(`Escrow ${input.escrowId} not found`);
      }
      const escrow = mapEscrowRow(res.rows[0]);

      if (
        escrow.status !== 'DRAFTING' &&
        escrow.status !== 'AWAITING_AGREEMENT'
      ) {
        return {
          escrow,
          transitionedToPayment: false,
          error: `Escrow is already in ${escrow.status} state.`,
        };
      }

      if (input.role === 'buyer') {
        if (escrow.sellerId === input.userId) {
          return {
            escrow,
            transitionedToPayment: false,
            error: 'You are already the Seller on this escrow.',
          };
        }
        if (escrow.buyerId !== null && escrow.buyerId !== input.userId) {
          return {
            escrow,
            transitionedToPayment: false,
            error: 'Only the designated Buyer can click Agree as Buyer.',
          };
        }
        escrow.buyerId = input.userId;
        escrow.buyerAgreed = true;
      } else {
        if (escrow.buyerId === input.userId) {
          return {
            escrow,
            transitionedToPayment: false,
            error: 'You are already the Buyer on this escrow.',
          };
        }
        if (escrow.sellerId !== null && escrow.sellerId !== input.userId) {
          return {
            escrow,
            transitionedToPayment: false,
            error: 'Only the designated Seller can click Agree as Seller.',
          };
        }
        escrow.sellerId = input.userId;
        escrow.sellerAgreed = true;
      }

      const bothAgreed = escrow.buyerAgreed && escrow.sellerAgreed;
      const nextStatus: EscrowStatus = bothAgreed
        ? 'AWAITING_PAYMENT'
        : 'AWAITING_AGREEMENT';
      if (bothAgreed) {
        assertValidTransition(escrow.status, 'AWAITING_PAYMENT');
      }

      const updatedRes = await client.query(
        `UPDATE escrows
         SET buyer_id = $2,
             seller_id = $3,
             buyer_agreed = $4,
             seller_agreed = $5,
             status = $6,
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [
          escrow.id,
          escrow.buyerId,
          escrow.sellerId,
          escrow.buyerAgreed,
          escrow.sellerAgreed,
          nextStatus,
        ],
      );
      const updated = mapEscrowRow(updatedRes.rows[0]);

      await this.insertEvent(client, {
        escrowId: updated.id,
        eventType: input.role === 'buyer' ? 'BUYER_AGREED' : 'SELLER_AGREED',
        actorId: input.userId,
        payload: { role: input.role },
      });

      if (bothAgreed) {
        await this.insertEvent(client, {
          escrowId: updated.id,
          eventType: 'AGREEMENT_COMPLETED',
          actorId: input.userId,
          payload: { buyerId: updated.buyerId, sellerId: updated.sellerId },
        });
      }

      return { escrow: updated, transitionedToPayment: bothAgreed };
    });
  }

  async setPaymentLink(input: {
    escrowId: string;
    paymentReference: string;
    paymentUrl: string;
    actorId?: number | null;
  }): Promise<EscrowRecord> {
    return this.withTransaction(async (client) => {
      const res = await client.query(
        `SELECT * FROM escrows WHERE id = $1 FOR UPDATE`,
        [input.escrowId],
      );
      if (!res.rows[0]) {
        throw new Error(`Escrow ${input.escrowId} not found`);
      }
      const escrow = mapEscrowRow(res.rows[0]);
      if (escrow.status !== 'AWAITING_PAYMENT') {
        throw new Error(
          `Payment link can only be generated in AWAITING_PAYMENT state (current: ${escrow.status})`,
        );
      }

      const updatedRes = await client.query(
        `UPDATE escrows
         SET payment_reference = $2,
             payment_url = $3,
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [input.escrowId, input.paymentReference, input.paymentUrl],
      );
      const updated = mapEscrowRow(updatedRes.rows[0]);

      await this.insertEvent(client, {
        escrowId: updated.id,
        eventType: 'PAYMENT_LINK_GENERATED',
        actorId: input.actorId ?? null,
        payload: {
          paymentReference: input.paymentReference,
          paymentUrl: input.paymentUrl,
        },
      });
      return updated;
    });
  }

  async markEscrowFunded(input: {
    escrowId: string;
    paymentReference: string;
    actorId?: number | null;
    source: 'paystack_webhook' | 'mock_checkout' | 'demo_pay';
  }): Promise<{ escrow: EscrowRecord; alreadyFunded: boolean }> {
    return this.withTransaction(async (client) => {
      const res = await client.query(
        `SELECT * FROM escrows WHERE id = $1 FOR UPDATE`,
        [input.escrowId],
      );
      if (!res.rows[0]) {
        throw new Error(`Escrow ${input.escrowId} not found`);
      }
      const escrow = mapEscrowRow(res.rows[0]);

      if (
        escrow.status === 'FUNDED' ||
        escrow.status === 'IN_DELIVERY' ||
        escrow.status === 'DISPUTED' ||
        escrow.status === 'RELEASED' ||
        escrow.status === 'REFUNDED'
      ) {
        return { escrow, alreadyFunded: true };
      }

      assertValidTransition(escrow.status, 'FUNDED');
      const updatedRes = await client.query(
        `UPDATE escrows
         SET status = 'FUNDED',
             payment_reference = $2,
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [escrow.id, input.paymentReference],
      );
      const updated = mapEscrowRow(updatedRes.rows[0]);

      await this.insertEvent(client, {
        escrowId: updated.id,
        eventType: 'ESCROW_FUNDED',
        actorId: input.actorId ?? null,
        payload: {
          paymentReference: input.paymentReference,
          source: input.source,
          amountKobo: updated.amountKobo,
        },
      });
      return { escrow: updated, alreadyFunded: false };
    });
  }

  async markAsShipped(input: {
    escrowId: string;
    trackingNote: string;
    actorId?: number | null;
  }): Promise<EscrowRecord> {
    return this.withTransaction(async (client) => {
      const res = await client.query(
        `SELECT * FROM escrows WHERE id = $1 FOR UPDATE`,
        [input.escrowId],
      );
      if (!res.rows[0]) {
        throw new Error(`Escrow ${input.escrowId} not found`);
      }
      const escrow = mapEscrowRow(res.rows[0]);
      assertValidTransition(escrow.status, 'IN_DELIVERY');

      const updatedRes = await client.query(
        `UPDATE escrows
         SET status = 'IN_DELIVERY',
             tracking_note = $2,
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [escrow.id, input.trackingNote.trim()],
      );
      const updated = mapEscrowRow(updatedRes.rows[0]);

      await this.insertEvent(client, {
        escrowId: updated.id,
        eventType: 'MARKED_IN_DELIVERY',
        actorId: input.actorId ?? null,
        payload: { trackingNote: updated.trackingNote },
      });
      return updated;
    });
  }

  async releaseEscrowByBuyer(input: {
    escrowId: string;
    actorId: number;
  }): Promise<{ escrow: EscrowRecord; error?: string }> {
    return this.withTransaction(async (client) => {
      const res = await client.query(
        `SELECT * FROM escrows WHERE id = $1 FOR UPDATE`,
        [input.escrowId],
      );
      if (!res.rows[0]) {
        throw new Error(`Escrow ${input.escrowId} not found`);
      }
      const escrow = mapEscrowRow(res.rows[0]);

      if (escrow.buyerId !== input.actorId) {
        return {
          escrow,
          error:
            'Only the Buyer can confirm delivery and release escrow funds.',
        };
      }

      if (escrow.status !== 'FUNDED' && escrow.status !== 'IN_DELIVERY') {
        return {
          escrow,
          error: `Cannot release funds while escrow is in ${escrow.status} state.`,
        };
      }

      assertValidTransition(escrow.status, 'RELEASED');
      const updatedRes = await client.query(
        `UPDATE escrows
         SET status = 'RELEASED',
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [escrow.id],
      );
      const updated = mapEscrowRow(updatedRes.rows[0]);

      await this.insertEvent(client, {
        escrowId: updated.id,
        eventType: 'FUNDS_RELEASED',
        actorId: input.actorId,
        payload: { releasedBy: 'buyer', amountKobo: updated.amountKobo },
      });
      return { escrow: updated };
    });
  }

  async openDispute(input: {
    escrowId: string;
    openedBy: number | null;
    reason: string;
    evidenceUrls?: string[];
  }): Promise<{ escrow: EscrowRecord; dispute: DisputeRecord }> {
    return this.withTransaction(async (client) => {
      return this.openDisputeInTx(client, input);
    });
  }

  private async openDisputeInTx(
    client: PoolClient,
    input: {
      escrowId: string;
      openedBy: number | null;
      reason: string;
      evidenceUrls?: string[];
    },
  ): Promise<{ escrow: EscrowRecord; dispute: DisputeRecord }> {
    const escrowRes = await client.query(
      `SELECT * FROM escrows WHERE id = $1 FOR UPDATE`,
      [input.escrowId],
    );
    if (!escrowRes.rows[0]) {
      throw new Error(`Escrow ${input.escrowId} not found`);
    }
    let escrow = mapEscrowRow(escrowRes.rows[0]);

    if (escrow.status !== 'DISPUTED') {
      assertValidTransition(escrow.status, 'DISPUTED');
      const updatedEscrowRes = await client.query(
        `UPDATE escrows
         SET status = 'DISPUTED', updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [escrow.id],
      );
      escrow = mapEscrowRow(updatedEscrowRes.rows[0]);
    }

    const activeRes = await client.query(
      `SELECT * FROM disputes
       WHERE escrow_id = $1 AND resolved_at IS NULL
       ORDER BY created_at DESC
       LIMIT 1
       FOR UPDATE`,
      [escrow.id],
    );

    if (activeRes.rows[0]) {
      const active = mapDisputeRow(activeRes.rows[0]);
      const merged = mergeUrls(active.evidenceUrls, input.evidenceUrls);
      const updatedDisputeRes = await client.query(
        `UPDATE disputes
         SET reason = $2,
             evidence_urls = $3::jsonb,
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [active.id, input.reason.trim() || active.reason, JSON.stringify(merged)],
      );
      const dispute = mapDisputeRow(updatedDisputeRes.rows[0]);
      await this.insertEvent(client, {
        escrowId: escrow.id,
        eventType: 'DISPUTE_EVIDENCE_ADDED',
        actorId: input.openedBy,
        payload: {
          reason: dispute.reason,
          evidenceCount: dispute.evidenceUrls.length,
        },
      });
      return { escrow, dispute };
    }

    const urls = mergeUrls([], input.evidenceUrls);
    const createdDisputeRes = await client.query(
      `INSERT INTO disputes (escrow_id, opened_by, reason, evidence_urls)
       VALUES ($1, $2, $3, $4::jsonb)
       RETURNING *`,
      [escrow.id, input.openedBy, input.reason.trim(), JSON.stringify(urls)],
    );
    const dispute = mapDisputeRow(createdDisputeRes.rows[0]);
    await this.insertEvent(client, {
      escrowId: escrow.id,
      eventType: 'DISPUTE_OPENED',
      actorId: input.openedBy,
      payload: { disputeId: dispute.id, reason: dispute.reason },
    });
    return { escrow, dispute };
  }

  async getActiveDispute(escrowId: string): Promise<DisputeRecord | null> {
    const res = await this.pool.query(
      `SELECT * FROM disputes
       WHERE escrow_id = $1
       ORDER BY created_at DESC
       LIMIT 1`,
      [escrowId],
    );
    return res.rows[0] ? mapDisputeRow(res.rows[0]) : null;
  }

  async proposeDisputeResolution(input: {
    escrowId: string;
    verdict: DisputeVerdict;
    refundPercent: number;
    reasoning: string;
    evidenceUrls?: string[];
    actorId?: number | null;
  }): Promise<{ escrow: EscrowRecord; dispute: DisputeRecord }> {
    return this.withTransaction(async (client) => {
      const opened = await this.openDisputeInTx(client, {
        escrowId: input.escrowId,
        openedBy: input.actorId ?? null,
        reason: 'Dispute evidence submitted for AI mediation',
        evidenceUrls: input.evidenceUrls,
      });

      const pct = Math.max(0, Math.min(100, Math.round(input.refundPercent)));
      const updatedRes = await client.query(
        `UPDATE disputes
         SET ai_verdict = $2,
             refund_percent = $3,
             ai_reasoning = $4,
             buyer_accepted = FALSE,
             seller_accepted = FALSE,
             escalated_to_human = FALSE,
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [opened.dispute.id, input.verdict, pct, input.reasoning.trim()],
      );
      const dispute = mapDisputeRow(updatedRes.rows[0]);

      await this.insertEvent(client, {
        escrowId: input.escrowId,
        eventType: 'AI_VERDICT_PROPOSED',
        actorId: input.actorId ?? null,
        payload: { verdict: dispute.aiVerdict, refundPercent: dispute.refundPercent },
      });

      return { escrow: opened.escrow, dispute };
    });
  }

  async acceptDisputeResolution(input: {
    escrowId: string;
    userId: number;
  }): Promise<{
    escrow: EscrowRecord;
    dispute: DisputeRecord;
    resolved: boolean;
    error?: string;
  }> {
    return this.withTransaction(async (client) => {
      const escrowRes = await client.query(
        `SELECT * FROM escrows WHERE id = $1 FOR UPDATE`,
        [input.escrowId],
      );
      if (!escrowRes.rows[0]) {
        throw new Error(`Escrow ${input.escrowId} not found`);
      }
      let escrow = mapEscrowRow(escrowRes.rows[0]);

      const disputeRes = await client.query(
        `SELECT * FROM disputes
         WHERE escrow_id = $1 AND resolved_at IS NULL
         ORDER BY created_at DESC
         LIMIT 1
         FOR UPDATE`,
        [escrow.id],
      );
      if (!disputeRes.rows[0]) {
        throw new Error('No active dispute found.');
      }
      let dispute = mapDisputeRow(disputeRes.rows[0]);

      if (!dispute.aiVerdict) {
        return {
          escrow,
          dispute,
          resolved: false,
          error: 'No active AI dispute verdict to accept.',
        };
      }

      if (escrow.buyerId === input.userId) {
        dispute.buyerAccepted = true;
      } else if (escrow.sellerId === input.userId) {
        dispute.sellerAccepted = true;
      } else {
        return {
          escrow,
          dispute,
          resolved: false,
          error: 'Only the Buyer or Seller can accept this resolution.',
        };
      }

      const bothAccepted = dispute.buyerAccepted && dispute.sellerAccepted;
      const updatedDisputeRes = await client.query(
        `UPDATE disputes
         SET buyer_accepted = $2,
             seller_accepted = $3,
             resolved_at = CASE WHEN $4 THEN NOW() ELSE NULL END,
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [
          dispute.id,
          dispute.buyerAccepted,
          dispute.sellerAccepted,
          bothAccepted,
        ],
      );
      dispute = mapDisputeRow(updatedDisputeRes.rows[0]);

      await this.insertEvent(client, {
        escrowId: escrow.id,
        eventType: 'RESOLUTION_ACCEPTED_BY_PARTY',
        actorId: input.userId,
        payload: {
          buyerAccepted: dispute.buyerAccepted,
          sellerAccepted: dispute.sellerAccepted,
        },
      });

      if (bothAccepted) {
        const targetStatus: EscrowStatus =
          dispute.aiVerdict === 'RELEASE_TO_SELLER' ? 'RELEASED' : 'REFUNDED';
        assertValidTransition(escrow.status, targetStatus);
        const updatedEscrowRes = await client.query(
          `UPDATE escrows
           SET status = $2, updated_at = NOW()
           WHERE id = $1
           RETURNING *`,
          [escrow.id, targetStatus],
        );
        escrow = mapEscrowRow(updatedEscrowRes.rows[0]);

        await this.insertEvent(client, {
          escrowId: escrow.id,
          eventType: 'DISPUTE_RESOLVED',
          actorId: input.userId,
          payload: {
            verdict: dispute.aiVerdict,
            refundPercent: dispute.refundPercent,
            finalStatus: targetStatus,
          },
        });
      }

      return { escrow, dispute, resolved: bothAccepted };
    });
  }

  async escalateDisputeToHuman(input: {
    escrowId: string;
    userId: number;
  }): Promise<{
    escrow: EscrowRecord;
    dispute: DisputeRecord;
    error?: string;
  }> {
    return this.withTransaction(async (client) => {
      const escrowRes = await client.query(
        `SELECT * FROM escrows WHERE id = $1 FOR UPDATE`,
        [input.escrowId],
      );
      if (!escrowRes.rows[0]) {
        throw new Error(`Escrow ${input.escrowId} not found`);
      }
      const escrow = mapEscrowRow(escrowRes.rows[0]);

      const disputeRes = await client.query(
        `SELECT * FROM disputes
         WHERE escrow_id = $1 AND resolved_at IS NULL
         ORDER BY created_at DESC
         LIMIT 1
         FOR UPDATE`,
        [escrow.id],
      );
      if (!disputeRes.rows[0]) {
        throw new Error('No active dispute found to escalate.');
      }
      let dispute = mapDisputeRow(disputeRes.rows[0]);

      if (escrow.buyerId !== input.userId && escrow.sellerId !== input.userId) {
        return {
          escrow,
          dispute,
          error: 'Only the Buyer or Seller can escalate this dispute.',
        };
      }

      const updatedRes = await client.query(
        `UPDATE disputes
         SET escalated_to_human = TRUE, updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [dispute.id],
      );
      dispute = mapDisputeRow(updatedRes.rows[0]);

      await this.insertEvent(client, {
        escrowId: escrow.id,
        eventType: 'DISPUTE_ESCALATED_TO_HUMAN',
        actorId: input.userId,
        payload: { disputeId: dispute.id },
      });

      return { escrow, dispute };
    });
  }

  async setCardMessageId(escrowId: string, messageId: number): Promise<void> {
    await this.pool.query(
      `UPDATE escrows SET card_message_id = $2 WHERE id = $1`,
      [escrowId, messageId],
    );
  }

  async resetChatEscrows(chatId: number): Promise<number> {
    const res = await this.pool.query(
      `DELETE FROM escrows WHERE chat_id = $1`,
      [chatId],
    );
    return res.rowCount ?? 0;
  }

  async logEvent(input: {
    escrowId: string;
    eventType: string;
    actorId?: number | null;
    payload?: Record<string, unknown>;
  }): Promise<EscrowEventRecord> {
    const res = await this.pool.query(
      `INSERT INTO escrow_events (escrow_id, event_type, actor_id, payload)
       VALUES ($1, $2, $3, $4::jsonb)
       RETURNING *`,
      [
        input.escrowId,
        input.eventType,
        input.actorId ?? null,
        JSON.stringify(input.payload ?? {}),
      ],
    );
    return mapEventRow(res.rows[0]);
  }

  async getRecentEvents(
    escrowId: string,
    limit = 5,
  ): Promise<EscrowEventRecord[]> {
    const res = await this.pool.query(
      `SELECT * FROM escrow_events
       WHERE escrow_id = $1
       ORDER BY created_at DESC, id DESC
       LIMIT $2`,
      [escrowId, limit],
    );
    return res.rows.map(mapEventRow);
  }

  private async insertEvent(
    client: PoolClient,
    input: {
      escrowId: string;
      eventType: string;
      actorId?: number | null;
      payload?: Record<string, unknown>;
    },
  ): Promise<void> {
    await client.query(
      `INSERT INTO escrow_events (escrow_id, event_type, actor_id, payload)
       VALUES ($1, $2, $3, $4::jsonb)`,
      [
        input.escrowId,
        input.eventType,
        input.actorId ?? null,
        JSON.stringify(input.payload ?? {}),
      ],
    );
  }

  private async withTransaction<T>(
    fn: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }
}

export function createStore(options: {
  useMockDb: boolean;
  databaseUrl?: string;
}): EscrowStore {
  if (options.useMockDb) {
    return new InMemoryEscrowStore();
  }
  if (!options.databaseUrl) {
    throw new Error('DATABASE_URL is required when USE_MOCK_DB is false');
  }
  return new PostgresEscrowStore(options.databaseUrl);
}
