import { tool } from 'ai';
import { z } from 'zod';
import {
  buildDisputeVerdictCard,
  buildEscrowCard,
  type CardMessagePayload,
} from '../bot/cards.js';
import { loadEscrowUsers } from '../bot/handlers.js';
import type { EnvConfig } from '../config.js';
import type { EscrowStore } from '../db/store.js';
import { generatePaymentLink } from '../payments/paystack.js';

export interface ToolTurnContext {
  chatId: number;
  actorId: number | null;
  evidenceUrls?: string[];
  store: EscrowStore;
  config: EnvConfig;
  capturedCard?: CardMessagePayload;
  capturedEscrowId?: string;
}

export function createEscrowTools(ctx: ToolTurnContext) {
  const { chatId, actorId, store, config } = ctx;

  return {
    create_or_update_escrow: tool({
      description:
        'Create a new escrow or update the active DRAFTING/AWAITING_AGREEMENT escrow in this chat with extracted deal terms and verifiable conditions. Returns the Escrow Draft Card payload.',
      inputSchema: z.object({
        item_description: z
          .string()
          .min(2)
          .describe('Clear description of the item or service being traded.'),
        amount_kobo: z
          .number()
          .int()
          .positive()
          .describe(
            'Total price in minor currency units (kobo for NGN, where ₦1 = 100 kobo).',
          ),
        currency: z
          .string()
          .min(3)
          .max(5)
          .default('NGN')
          .describe('3-letter ISO currency code, default NGN.'),
        agreed_conditions: z
          .array(z.string().min(1))
          .min(1)
          .describe(
            'Concrete, verifiable conditions the item/delivery must satisfy.',
          ),
        delivery_deadline: z
          .string()
          .optional()
          .describe('Optional delivery timeframe or deadline.'),
        buyer_username: z
          .string()
          .optional()
          .describe('Optional Telegram @username of the buyer if known.'),
        seller_username: z
          .string()
          .optional()
          .describe('Optional Telegram @username of the seller if known.'),
      }),
      execute: async (input) => {
        try {
          const buyerUser = input.buyer_username
            ? await store.findUserByUsername(input.buyer_username)
            : null;
          const sellerUser = input.seller_username
            ? await store.findUserByUsername(input.seller_username)
            : null;

          const { escrow, created } = await store.createOrUpdateDraftEscrow({
            chatId,
            itemDescription: input.item_description,
            amountKobo: input.amount_kobo,
            currency: input.currency,
            agreedConditions: input.agreed_conditions,
            deliveryDeadline: input.delivery_deadline ?? null,
            buyerId: buyerUser?.telegramUserId ?? null,
            sellerId: sellerUser?.telegramUserId ?? null,
            actorId,
          });

          const users = await loadEscrowUsers(store, escrow);
          const card = buildEscrowCard(escrow, users);
          ctx.capturedCard = card;
          ctx.capturedEscrowId = escrow.id;

          return {
            ok: true,
            created,
            escrowId: escrow.id,
            status: escrow.status,
            cardText: card.text,
          };
        } catch (err) {
          return {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      },
    }),

    generate_payment_link: tool({
      description:
        'Generate a Paystack test payment URL (or built-in mock checkout URL) for an escrow in AWAITING_PAYMENT state and log PAYMENT_LINK_GENERATED.',
      inputSchema: z.object({
        escrow_id: z
          .string()
          .optional()
          .describe('Optional escrow UUID; defaults to the active chat escrow.'),
      }),
      execute: async (input) => {
        try {
          const escrow = input.escrow_id
            ? await store.getEscrowById(input.escrow_id)
            : await store.getActiveEscrowByChat(chatId);

          if (!escrow) {
            return { ok: false, error: 'No active escrow found in this chat.' };
          }
          if (escrow.status !== 'AWAITING_PAYMENT') {
            return {
              ok: false,
              error: `Cannot generate payment link in ${escrow.status} state. Both Buyer and Seller must click Agree first.`,
            };
          }

          const buyerUser =
            escrow.buyerId !== null
              ? await store.getUser(escrow.buyerId)
              : null;

          const generated = await generatePaymentLink({
            escrow,
            buyerEmail: buyerUser?.email,
            paystackSecretKey: config.PAYSTACK_SECRET_KEY,
            publicBaseUrl: config.PUBLIC_BASE_URL,
          });

          const updated = await store.setPaymentLink({
            escrowId: escrow.id,
            paymentReference: generated.paymentReference,
            paymentUrl: generated.paymentUrl,
            actorId,
          });

          const users = await loadEscrowUsers(store, updated);
          const card = buildEscrowCard(updated, users);
          ctx.capturedCard = card;
          ctx.capturedEscrowId = updated.id;

          return {
            ok: true,
            escrowId: updated.id,
            paymentUrl: updated.paymentUrl,
            paymentReference: updated.paymentReference,
            mode: generated.mode,
          };
        } catch (err) {
          return {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      },
    }),

    mark_as_shipped: tool({
      description:
        'Record courier/tracking details and transition a FUNDED escrow to IN_DELIVERY.',
      inputSchema: z.object({
        tracking_note: z
          .string()
          .min(2)
          .describe('Courier name, waybill/tracking number, or dispatch details.'),
        escrow_id: z
          .string()
          .optional()
          .describe('Optional escrow UUID; defaults to the active chat escrow.'),
      }),
      execute: async (input) => {
        try {
          const escrow = input.escrow_id
            ? await store.getEscrowById(input.escrow_id)
            : await store.getActiveEscrowByChat(chatId);

          if (!escrow) {
            return { ok: false, error: 'No active escrow found in this chat.' };
          }
          if (escrow.status !== 'FUNDED') {
            return {
              ok: false,
              error: `Can only mark as shipped when escrow is FUNDED (current: ${escrow.status}).`,
            };
          }

          const updated = await store.markAsShipped({
            escrowId: escrow.id,
            trackingNote: input.tracking_note,
            actorId,
          });

          const users = await loadEscrowUsers(store, updated);
          const card = buildEscrowCard(updated, users);
          ctx.capturedCard = card;
          ctx.capturedEscrowId = updated.id;

          return {
            ok: true,
            escrowId: updated.id,
            status: updated.status,
            trackingNote: updated.trackingNote,
          };
        } catch (err) {
          return {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      },
    }),

    open_dispute: tool({
      description:
        'Open a dispute on a FUNDED or IN_DELIVERY escrow and record the reason and any evidence URLs.',
      inputSchema: z.object({
        reason: z
          .string()
          .min(3)
          .describe('Neutral summary of the reported issue or discrepancy.'),
        evidence_urls: z
          .array(z.string())
          .optional()
          .describe('Optional list of evidence file references or URLs.'),
        escrow_id: z
          .string()
          .optional()
          .describe('Optional escrow UUID; defaults to the active chat escrow.'),
      }),
      execute: async (input) => {
        try {
          const escrow = input.escrow_id
            ? await store.getEscrowById(input.escrow_id)
            : await store.getActiveEscrowByChat(chatId);

          if (!escrow) {
            return { ok: false, error: 'No active escrow found in this chat.' };
          }
          if (
            escrow.status !== 'FUNDED' &&
            escrow.status !== 'IN_DELIVERY' &&
            escrow.status !== 'DISPUTED'
          ) {
            return {
              ok: false,
              error: `Disputes can only be opened on FUNDED or IN_DELIVERY escrows (current: ${escrow.status}).`,
            };
          }

          const mergedUrls = [
            ...(ctx.evidenceUrls ?? []),
            ...(input.evidence_urls ?? []),
          ];

          const opened = await store.openDispute({
            escrowId: escrow.id,
            openedBy: actorId,
            reason: input.reason,
            evidenceUrls: mergedUrls,
          });

          const users = await loadEscrowUsers(store, opened.escrow);
          const card = buildEscrowCard(opened.escrow, users, opened.dispute);
          ctx.capturedCard = card;
          ctx.capturedEscrowId = opened.escrow.id;

          return {
            ok: true,
            escrowId: opened.escrow.id,
            disputeId: opened.dispute.id,
            status: opened.escrow.status,
          };
        } catch (err) {
          return {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      },
    }),

    propose_dispute_resolution: tool({
      description:
        'Propose a neutral AI dispute verdict after comparing uploaded photo evidence against agreed_conditions and chat history.',
      inputSchema: z.object({
        verdict: z.enum([
          'FULL_REFUND',
          'PARTIAL_REFUND',
          'RELEASE_TO_SELLER',
        ]),
        refund_percent: z
          .number()
          .int()
          .min(0)
          .max(100)
          .describe(
            'Percentage of escrow amount refunded to Buyer (100 for FULL_REFUND, 0 for RELEASE_TO_SELLER, 1-99 for PARTIAL_REFUND).',
          ),
        reasoning: z
          .string()
          .min(10)
          .describe(
            'Concise, strictly neutral 2-3 sentence explanation citing visual evidence and agreed conditions.',
          ),
        escrow_id: z
          .string()
          .optional()
          .describe('Optional escrow UUID; defaults to the active chat escrow.'),
      }),
      execute: async (input) => {
        try {
          const escrow = input.escrow_id
            ? await store.getEscrowById(input.escrow_id)
            : await store.getActiveEscrowByChat(chatId);

          if (!escrow) {
            return { ok: false, error: 'No active escrow found in this chat.' };
          }
          if (
            escrow.status !== 'FUNDED' &&
            escrow.status !== 'IN_DELIVERY' &&
            escrow.status !== 'DISPUTED'
          ) {
            return {
              ok: false,
              error: `Cannot propose dispute resolution in ${escrow.status} state.`,
            };
          }

          const resolved = await store.proposeDisputeResolution({
            escrowId: escrow.id,
            verdict: input.verdict,
            refundPercent: input.refund_percent,
            reasoning: input.reasoning,
            evidenceUrls: ctx.evidenceUrls,
            actorId,
          });

          const users = await loadEscrowUsers(store, resolved.escrow);
          const card = buildDisputeVerdictCard(
            resolved.escrow,
            resolved.dispute,
            users,
          );
          ctx.capturedCard = card;
          ctx.capturedEscrowId = resolved.escrow.id;

          return {
            ok: true,
            escrowId: resolved.escrow.id,
            disputeId: resolved.dispute.id,
            verdict: resolved.dispute.aiVerdict,
            refundPercent: resolved.dispute.refundPercent,
          };
        } catch (err) {
          return {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      },
    }),
  };
}
