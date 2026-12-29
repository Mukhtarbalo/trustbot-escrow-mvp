import type { Api, Bot, Context } from 'grammy';
import type { EnvConfig } from '../config.js';
import type { EscrowRecord, EscrowStore, UserRecord } from '../db/store.js';
import type { EscrowOrchestrator } from '../agent/orchestrator.js';
import {
  buildEscrowCard,
  buildDisputeVerdictCard,
  buildStatusMessage,
  escapeHtml,
  type CardMessagePayload,
} from './cards.js';
import { generatePaymentLink } from '../payments/paystack.js';

export interface HandlerDependencies {
  store: EscrowStore;
  orchestrator: EscrowOrchestrator;
  config: EnvConfig;
}

function isGroupChat(ctx: Context): boolean {
  const type = ctx.chat?.type;
  return type === 'group' || type === 'supergroup';
}

function getSenderLabel(ctx: Context): string {
  const from = ctx.from;
  if (!from) return 'Unknown';
  if (from.username) return `@${from.username}`;
  return from.first_name || `User ${from.id}`;
}

async function upsertSender(
  store: EscrowStore,
  ctx: Context,
): Promise<UserRecord | null> {
  if (!ctx.from) return null;
  return store.upsertUser({
    telegramUserId: ctx.from.id,
    username: ctx.from.username ?? null,
    firstName: ctx.from.first_name ?? null,
  });
}

export async function loadEscrowUsers(
  store: EscrowStore,
  escrow: EscrowRecord,
): Promise<{ buyer: UserRecord | null; seller: UserRecord | null }> {
  const [buyer, seller] = await Promise.all([
    escrow.buyerId !== null ? store.getUser(escrow.buyerId) : Promise.resolve(null),
    escrow.sellerId !== null
      ? store.getUser(escrow.sellerId)
      : Promise.resolve(null),
  ]);
  return { buyer, seller };
}

export async function sendEscrowCard(
  api: Api,
  store: EscrowStore,
  chatId: number,
  card: CardMessagePayload,
  escrowId?: string,
): Promise<void> {
  const sent = await api.sendMessage(chatId, card.text, {
    parse_mode: 'HTML',
    reply_markup: card.replyMarkup,
  });
  if (escrowId) {
    await store.setCardMessageId(escrowId, sent.message_id).catch(() => {});
  }
}

async function editOrSendCard(
  ctx: Context,
  store: EscrowStore,
  card: CardMessagePayload,
  escrowId: string,
): Promise<void> {
  try {
    await ctx.editMessageText(card.text, {
      parse_mode: 'HTML',
      reply_markup: card.replyMarkup,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes('message is not modified')) {
      return;
    }
    if (ctx.chat?.id) {
      await sendEscrowCard(ctx.api, store, ctx.chat.id, card, escrowId);
    }
  }
}

export function registerBotHandlers(
  bot: Bot,
  deps: HandlerDependencies,
): void {
  const { store, orchestrator, config } = deps;

  // /start — Introduces TrustBot and checks group chat context
  bot.command('start', async (ctx) => {
    try {
      await upsertSender(store, ctx);
      if (!isGroupChat(ctx)) {
        await ctx.reply(
          [
            '<b>🛡️ Welcome to TrustBot</b> — Autonomous AI Escrow & Dispute Mediator.',
            '',
            '⚠️ Please add me to a <b>Telegram group chat</b> with both the Buyer and Seller so I can mediate your deal.',
            'Once in the group, simply discuss the item, price, and conditions naturally!',
          ].join('\n'),
          { parse_mode: 'HTML' },
        );
        return;
      }

      await ctx.reply(
        [
          '<b>🛡️ TrustBot is active in this group!</b>',
          '',
          'Talk naturally about what you are buying/selling, the price (e.g. <code>₦150,000</code>), and delivery conditions.',
          'I will draft an Escrow Card, lock both parties’ agreement, generate a Paystack/checkout link, track delivery, and mediate any disputes using photo evidence.',
          '',
          '<b>Commands:</b> /status · /demo_pay · /reset',
        ].join('\n'),
        { parse_mode: 'HTML' },
      );
    } catch (err) {
      console.error('[bot] /start error:', err);
    }
  });

  // /status — Current escrow card + last 5 timestamped audit log entries
  bot.command('status', async (ctx) => {
    try {
      if (!ctx.chat) return;
      const escrow = await store.getLatestEscrowByChat(ctx.chat.id);
      if (!escrow) {
        await ctx.reply(
          'No escrow found in this chat yet. Discuss your deal terms in the chat to start one!',
        );
        return;
      }

      const [events, users, dispute] = await Promise.all([
        store.getRecentEvents(escrow.id, 5),
        loadEscrowUsers(store, escrow),
        store.getActiveDispute(escrow.id),
      ]);

      const payload = buildStatusMessage(escrow, events, users, dispute);
      await ctx.reply(payload.text, {
        parse_mode: 'HTML',
        reply_markup: payload.replyMarkup,
      });
    } catch (err) {
      console.error('[bot] /status error:', err);
      await ctx.reply('Could not fetch escrow status right now.').catch(() => {});
    }
  });

  // /demo_pay — Live-pitch helper: simulates a verified Paystack webhook for AWAITING_PAYMENT
  bot.command('demo_pay', async (ctx) => {
    try {
      if (!ctx.chat) return;
      const escrow = await store.getActiveEscrowByChat(ctx.chat.id);
      if (!escrow) {
        await ctx.reply('No active escrow in this chat.');
        return;
      }
      if (escrow.status !== 'AWAITING_PAYMENT') {
        await ctx.reply(
          `⚠️ <code>/demo_pay</code> requires status <b>AWAITING_PAYMENT</b> (current: <b>${escapeHtml(escrow.status)}</b>).`,
          { parse_mode: 'HTML' },
        );
        return;
      }

      const ref = escrow.paymentReference ?? `demo_pay_${Date.now()}`;
      const { escrow: funded } = await store.markEscrowFunded({
        escrowId: escrow.id,
        paymentReference: ref,
        actorId: ctx.from?.id ?? null,
        source: 'demo_pay',
      });
      const users = await loadEscrowUsers(store, funded);
      const card = buildEscrowCard(funded, users);
      await sendEscrowCard(ctx.api, store, ctx.chat.id, card, funded.id);
    } catch (err) {
      console.error('[bot] /demo_pay error:', err);
      await ctx.reply('Failed to simulate payment.').catch(() => {});
    }
  });

  // /reset — Clears active escrow and chat history for clean demo reruns
  bot.command('reset', async (ctx) => {
    try {
      if (!ctx.chat) return;
      const removed = await store.resetChatEscrows(ctx.chat.id);
      orchestrator.clearChatHistory(ctx.chat.id);
      await ctx.reply(
        `🔄 Reset complete (${removed} escrow record(s) cleared, chat context wiped). Ready for a new deal!`,
      );
    } catch (err) {
      console.error('[bot] /reset error:', err);
      await ctx.reply('Failed to reset chat escrow.').catch(() => {});
    }
  });

  // Inline keyboard callback handlers
  bot.on('callback_query:data', async (ctx) => {
    const data = ctx.callbackQuery.data;
    const userId = ctx.from.id;

    try {
      await upsertSender(store, ctx);

      if (data.startsWith('agree:buyer:') || data.startsWith('agree:seller:')) {
        const [, roleStr, escrowId] = data.split(':');
        if (!escrowId || (roleStr !== 'buyer' && roleStr !== 'seller')) {
          await ctx.answerCallbackQuery({ text: 'Invalid agreement action.' });
          return;
        }

        const result = await store.recordPartyAgreement({
          escrowId,
          userId,
          role: roleStr,
        });

        if (result.error) {
          await ctx.answerCallbackQuery({
            text: result.error,
            show_alert: true,
          });
          return;
        }

        let currentEscrow = result.escrow;
        if (result.transitionedToPayment) {
          const buyerUser =
            currentEscrow.buyerId !== null
              ? await store.getUser(currentEscrow.buyerId)
              : null;
          const link = await generatePaymentLink({
            escrow: currentEscrow,
            buyerEmail: buyerUser?.email,
            paystackSecretKey: config.PAYSTACK_SECRET_KEY,
            publicBaseUrl: config.PUBLIC_BASE_URL,
          });
          currentEscrow = await store.setPaymentLink({
            escrowId: currentEscrow.id,
            paymentReference: link.paymentReference,
            paymentUrl: link.paymentUrl,
            actorId: userId,
          });
        }

        const users = await loadEscrowUsers(store, currentEscrow);
        const card = buildEscrowCard(currentEscrow, users);
        await editOrSendCard(ctx, store, card, currentEscrow.id);

        await ctx.answerCallbackQuery({
          text: result.transitionedToPayment
            ? 'Both parties agreed! Payment link generated.'
            : `${roleStr === 'buyer' ? 'Buyer' : 'Seller'} agreement recorded.`,
        });
        return;
      }

      if (data.startsWith('release:')) {
        const escrowId = data.slice('release:'.length);
        const result = await store.releaseEscrowByBuyer({
          escrowId,
          actorId: userId,
        });

        if (result.error) {
          await ctx.answerCallbackQuery({
            text: result.error,
            show_alert: true,
          });
          return;
        }

        const users = await loadEscrowUsers(store, result.escrow);
        const card = buildEscrowCard(result.escrow, users);
        await editOrSendCard(ctx, store, card, result.escrow.id);
        await ctx.answerCallbackQuery({
          text: 'Delivery confirmed! Funds released to Seller.',
        });
        return;
      }

      if (data.startsWith('dispute:')) {
        const escrowId = data.slice('dispute:'.length);
        const escrow = await store.getEscrowById(escrowId);
        if (!escrow) {
          await ctx.answerCallbackQuery({ text: 'Escrow not found.' });
          return;
        }
        if (escrow.buyerId !== userId && escrow.sellerId !== userId) {
          await ctx.answerCallbackQuery({
            text: 'Only the Buyer or Seller can open a dispute.',
            show_alert: true,
          });
          return;
        }

        const opened = await store.openDispute({
          escrowId,
          openedBy: userId,
          reason: 'Dispute opened via inline button',
        });
        const users = await loadEscrowUsers(store, opened.escrow);
        const card = buildEscrowCard(opened.escrow, users, opened.dispute);
        await editOrSendCard(ctx, store, card, opened.escrow.id);
        await ctx.answerCallbackQuery({
          text: 'Dispute opened. Upload photo evidence in chat.',
        });
        return;
      }

      if (data.startsWith('dispute_accept:')) {
        const escrowId = data.slice('dispute_accept:'.length);
        const result = await store.acceptDisputeResolution({
          escrowId,
          userId,
        });

        if (result.error) {
          await ctx.answerCallbackQuery({
            text: result.error,
            show_alert: true,
          });
          return;
        }

        const users = await loadEscrowUsers(store, result.escrow);
        const card = result.resolved
          ? buildEscrowCard(result.escrow, users, result.dispute)
          : buildDisputeVerdictCard(result.escrow, result.dispute, users);
        await editOrSendCard(ctx, store, card, result.escrow.id);

        await ctx.answerCallbackQuery({
          text: result.resolved
            ? `Resolution finalized (${result.escrow.status})!`
            : 'Acceptance recorded. Waiting for the other party.',
        });
        return;
      }

      if (data.startsWith('dispute_escalate:')) {
        const escrowId = data.slice('dispute_escalate:'.length);
        const result = await store.escalateDisputeToHuman({
          escrowId,
          userId,
        });

        if (result.error) {
          await ctx.answerCallbackQuery({
            text: result.error,
            show_alert: true,
          });
          return;
        }

        const users = await loadEscrowUsers(store, result.escrow);
        const card = buildDisputeVerdictCard(result.escrow, result.dispute, users);
        await editOrSendCard(ctx, store, card, result.escrow.id);
        await ctx.answerCallbackQuery({
          text: 'Dispute escalated to human arbiter.',
        });
        return;
      }

      await ctx.answerCallbackQuery({ text: 'Unknown action.' });
    } catch (err) {
      console.error('[bot] callback_query error:', err);
      await ctx
        .answerCallbackQuery({
          text: 'Action failed. Please try again.',
          show_alert: true,
        })
        .catch(() => {});
    }
  });

  // Multimodal photo dispute listener
  bot.on('message:photo', async (ctx) => {
    try {
      if (!ctx.chat || !isGroupChat(ctx) || !ctx.from) return;
      await upsertSender(store, ctx);

      const senderLabel = getSenderLabel(ctx);
      const caption = ctx.message.caption?.trim() ?? '';
      if (caption) {
        orchestrator.recordMessage(ctx.chat.id, {
          senderId: ctx.from.id,
          senderLabel,
          text: `[Photo caption] ${caption}`,
        });
      }

      const escrow = await store.getActiveEscrowByChat(ctx.chat.id);
      if (
        !escrow ||
        (escrow.status !== 'FUNDED' &&
          escrow.status !== 'IN_DELIVERY' &&
          escrow.status !== 'DISPUTED')
      ) {
        return;
      }

      const photos = ctx.message.photo;
      const highestRes = photos[photos.length - 1];
      if (!highestRes) return;

      await ctx.replyWithChatAction('typing').catch(() => {});
      const file = await ctx.api.getFile(highestRes.file_id);
      if (!file.file_path) {
        await ctx.reply(
          '⚠️ Could not retrieve the photo file path from Telegram.',
        );
        return;
      }

      const downloadUrl = `https://api.telegram.org/file/bot${config.TELEGRAM_BOT_TOKEN}/${file.file_path}`;
      const res = await fetch(downloadUrl);
      if (!res.ok) {
        throw new Error(`Telegram file download failed with status ${res.status}`);
      }
      const imageBuffer = Buffer.from(await res.arrayBuffer());
      const mimeType = file.file_path.endsWith('.png')
        ? 'image/png'
        : file.file_path.endsWith('.webp')
          ? 'image/webp'
          : 'image/jpeg';

      // Store a token-free Telegram file reference as evidence URL
      const evidenceRef = `tg://file/${highestRes.file_id}`;

      const outcome = await orchestrator.processDisputePhoto({
        chatId: ctx.chat.id,
        senderId: ctx.from.id,
        senderLabel,
        caption,
        imageBuffer,
        mimeType,
        evidenceUrl: evidenceRef,
      });

      if (outcome.cardPayload) {
        await sendEscrowCard(
          ctx.api,
          store,
          ctx.chat.id,
          outcome.cardPayload,
          outcome.cardEscrowId,
        );
      } else if (outcome.replyText) {
        await ctx.reply(outcome.replyText);
      }
    } catch (err) {
      console.error('[bot] photo dispute error:', err);
      await ctx
        .reply(
          '⚠️ I encountered an error analyzing that photo. Please resend or describe the issue in text.',
        )
        .catch(() => {});
    }
  });

  // Natural-language group chat handler
  bot.on('message:text', async (ctx) => {
    try {
      if (!ctx.chat || !ctx.from) return;
      const text = ctx.message.text.trim();
      if (!text || text.startsWith('/')) return;

      await upsertSender(store, ctx);
      const senderLabel = getSenderLabel(ctx);

      orchestrator.recordMessage(ctx.chat.id, {
        senderId: ctx.from.id,
        senderLabel,
        text,
      });

      if (!isGroupChat(ctx)) {
        await ctx.reply(
          'Please add me to a group chat with your Buyer or Seller so we can set up an escrow together.',
        );
        return;
      }

      const result = await orchestrator.processTextMessage({
        chatId: ctx.chat.id,
        senderId: ctx.from.id,
        senderLabel,
        text,
      });

      if (result.cardPayload) {
        await sendEscrowCard(
          ctx.api,
          store,
          ctx.chat.id,
          result.cardPayload,
          result.cardEscrowId,
        );
      }

      if (result.replyText.trim()) {
        await ctx.reply(result.replyText.trim(), { parse_mode: 'HTML' }).catch(
          async () => {
            // Fallback to plain text if LLM output included unescaped angle brackets
            await ctx.reply(result.replyText.trim());
          },
        );
      }
    } catch (err) {
      console.error('[bot] message:text error:', err);
    }
  });
}
