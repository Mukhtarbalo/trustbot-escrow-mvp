import { serve } from '@hono/node-server';
import { run, type RunnerHandle } from '@grammyjs/runner';
import { Bot, webhookCallback } from 'grammy';
import { Hono } from 'hono';
import { createOrchestrator } from './agent/orchestrator.js';
import { buildEscrowCard, escapeHtml, formatMoney } from './bot/cards.js';
import {
  loadEscrowUsers,
  registerBotHandlers,
  sendEscrowCard,
} from './bot/handlers.js';
import { getConfig } from './config.js';
import { createStore, type EscrowRecord } from './db/store.js';
import {
  parsePaystackWebhookPayload,
  verifyPaystackSignature,
} from './payments/paystack.js';

function renderMockCheckoutHtml(
  escrow: EscrowRecord,
  options: { paidNow?: boolean; error?: string } = {},
): string {
  const alreadyFunded =
    escrow.status !== 'AWAITING_PAYMENT' &&
    escrow.status !== 'DRAFTING' &&
    escrow.status !== 'AWAITING_AGREEMENT';
  const isPaid = options.paidNow || alreadyFunded;
  const amountDisplay = formatMoney(escrow.amountKobo, escrow.currency);

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>TrustBot Escrow Checkout</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #0b1120; color: #f8fafc; margin: 0; padding: 24px; display: flex; justify-content: center; align-items: center; min-height: 100vh; }
    .card { background: #111827; border: 1px solid #1f2937; border-radius: 16px; max-width: 440px; width: 100%; padding: 28px; box-shadow: 0 20px 40px rgba(0,0,0,0.4); }
    .badge { display: inline-block; padding: 4px 10px; border-radius: 999px; font-size: 12px; font-weight: 600; background: ${isPaid ? '#065f46' : '#1e3a8a'}; color: ${isPaid ? '#a7f3d0' : '#bfdbfe'}; }
    h1 { font-size: 20px; margin: 14px 0 6px; }
    .amount { font-size: 32px; font-weight: 800; margin: 12px 0; color: #38bdf8; }
    .meta { background: #0f172a; border-radius: 10px; padding: 14px; font-size: 14px; line-height: 1.6; color: #cbd5e1; margin: 16px 0; }
    button { width: 100%; padding: 14px 18px; border: 0; border-radius: 10px; background: #10b981; color: #052e16; font-size: 16px; font-weight: 700; cursor: pointer; }
    button:hover { background: #34d399; }
    .err { background: #7f1d1d; color: #fecaca; padding: 10px 12px; border-radius: 8px; margin-bottom: 12px; font-size: 14px; }
    .done { background: #064e3b; color: #a7f3d0; padding: 14px; border-radius: 10px; font-size: 14px; line-height: 1.5; }
  </style>
</head>
<body>
  <div class="card">
    <span class="badge">${isPaid ? 'LOCKED IN ESCROW' : 'TRUSTBOT TEST CHECKOUT'}</span>
    <h1>${escapeHtml(escrow.itemDescription)}</h1>
    <div class="amount">${amountDisplay}</div>
    <div class="meta">
      <div><strong>Escrow ID:</strong> <code>${escapeHtml(escrow.id.slice(0, 8))}</code></div>
      <div><strong>Status:</strong> ${escapeHtml(escrow.status)}</div>
      <div><strong>Conditions:</strong> ${escrow.agreedConditions.length ? escrow.agreedConditions.map(escapeHtml).join(', ') : 'Standard delivery'}</div>
    </div>
    ${options.error ? `<div class="err">${escapeHtml(options.error)}</div>` : ''}
    ${
      isPaid
        ? `<div class="done"><strong>Payment Verified!</strong> Funds are locked in TrustBot escrow. Return to your Telegram group chat to continue.</div>`
        : `<form method="POST" action="/pay/${encodeURIComponent(escrow.id)}/complete">
             <button type="submit">Pay ${amountDisplay} into Escrow</button>
           </form>`
    }
  </div>
</body>
</html>`;
}

async function main(): Promise<void> {
  const config = getConfig();
  const store = createStore({
    useMockDb: config.USE_MOCK_DB,
    databaseUrl: config.DATABASE_URL,
  });
  await store.init();
  console.log(
    `[db] Initialized ${config.USE_MOCK_DB ? 'in-memory mock store' : 'PostgreSQL store'}`,
  );

  const bot = new Bot(config.TELEGRAM_BOT_TOKEN);
  bot.catch((err) => {
    console.error('[bot] Unhandled grammY error:', err.error);
  });

  const orchestrator = createOrchestrator({ store, config });
  registerBotHandlers(bot, { store, orchestrator, config });

  const app = new Hono();

  app.get('/health', (c) =>
    c.json({
      ok: true,
      mode: config.POLLING ? 'polling' : 'webhook',
      db: config.USE_MOCK_DB ? 'mock' : 'postgres',
    }),
  );

  // 1-click mock checkout page (Paystack fallback / instant demo checkout)
  app.get('/pay/:escrowId', async (c) => {
    const escrowId = c.req.param('escrowId');
    const escrow = await store.getEscrowById(escrowId);
    if (!escrow) {
      return c.html('<h1>Escrow not found</h1>', 404);
    }
    return c.html(renderMockCheckoutHtml(escrow));
  });

  app.post('/pay/:escrowId/complete', async (c) => {
    const escrowId = c.req.param('escrowId');
    const escrow = await store.getEscrowById(escrowId);
    if (!escrow) {
      return c.html('<h1>Escrow not found</h1>', 404);
    }
    if (escrow.status !== 'AWAITING_PAYMENT') {
      return c.html(
        renderMockCheckoutHtml(escrow, {
          error:
            escrow.status === 'FUNDED' || escrow.status === 'IN_DELIVERY'
              ? undefined
              : `Escrow cannot be paid while in ${escrow.status} state.`,
        }),
      );
    }

    const ref = escrow.paymentReference ?? `mock_${Date.now()}`;
    const { escrow: funded, alreadyFunded } = await store.markEscrowFunded({
      escrowId: escrow.id,
      paymentReference: ref,
      actorId: escrow.buyerId,
      source: 'mock_checkout',
    });

    if (!alreadyFunded) {
      try {
        const users = await loadEscrowUsers(store, funded);
        const card = buildEscrowCard(funded, users);
        await sendEscrowCard(bot.api, store, funded.chatId, card, funded.id);
      } catch (err) {
        console.error('[checkout] Failed to post funded card to Telegram:', err);
      }
    }

    return c.html(renderMockCheckoutHtml(funded, { paidNow: true }));
  });

  // Paystack Webhook endpoint (verifies HMAC-SHA512 signature)
  app.post('/webhooks/paystack', async (c) => {
    const rawBody = await c.req.text();
    const signature = c.req.header('x-paystack-signature');

    if (
      !config.PAYSTACK_SECRET_KEY ||
      !verifyPaystackSignature(rawBody, signature, config.PAYSTACK_SECRET_KEY)
    ) {
      return c.json({ error: 'Invalid Paystack signature' }, 401);
    }

    const event = parsePaystackWebhookPayload(rawBody);
    if (!event) {
      return c.json({ error: 'Malformed webhook payload' }, 400);
    }

    if (event.event !== 'charge.success' || event.status !== 'success') {
      return c.json({ received: true, ignored: true });
    }

    const escrow =
      (event.escrowId
        ? await store.getEscrowById(event.escrowId)
        : null) ?? (await store.getEscrowByPaymentRef(event.reference));

    if (!escrow) {
      return c.json({ received: true, escrowFound: false });
    }

    if (event.amount < escrow.amountKobo) {
      console.warn(
        `[paystack] Underpayment ignored for escrow ${escrow.id}: got ${event.amount}, expected ${escrow.amountKobo}`,
      );
      return c.json({ error: 'Amount mismatch' }, 400);
    }

    const { escrow: funded, alreadyFunded } = await store.markEscrowFunded({
      escrowId: escrow.id,
      paymentReference: event.reference,
      actorId: escrow.buyerId,
      source: 'paystack_webhook',
    });

    if (!alreadyFunded) {
      try {
        const users = await loadEscrowUsers(store, funded);
        const card = buildEscrowCard(funded, users);
        await sendEscrowCard(bot.api, store, funded.chatId, card, funded.id);
      } catch (err) {
        console.error('[paystack] Failed to send Telegram card:', err);
      }
    }

    return c.json({ received: true, funded: true, escrowId: funded.id });
  });

  // Telegram webhook route (used when POLLING=false)
  if (!config.POLLING) {
    app.post(
      '/webhooks/telegram',
      webhookCallback(bot, 'hono', {
        secretToken: config.WEBHOOK_SECRET || undefined,
      }),
    );
  }

  const server = serve({
    fetch: app.fetch,
    port: config.PORT,
  });
  console.log(`[http] Listening on http://localhost:${config.PORT}`);

  let runner: RunnerHandle | null = null;
  if (config.POLLING) {
    await bot.api.deleteWebhook({ drop_pending_updates: false });
    runner = run(bot);
    console.log('[bot] Started in POLLING mode (@grammyjs/runner)');
  } else {
    await bot.init();
    const webhookEndpoint = `${config.WEBHOOK_URL.replace(/\/$/, '')}/webhooks/telegram`;
    await bot.api.setWebhook(webhookEndpoint, {
      secret_token: config.WEBHOOK_SECRET || undefined,
    });
    console.log(`[bot] Started in WEBHOOK mode -> ${webhookEndpoint}`);
  }

  const shutdown = async () => {
    console.log('\n[app] Shutting down...');
    if (runner) {
      await runner.stop();
    }
    server.close();
    await store.close();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

main().catch((err) => {
  console.error('[fatal] Startup failed:', err);
  process.exit(1);
});
