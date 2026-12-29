"""FastAPI server + python-telegram-bot lifecycle + Paystack webhook + mock checkout."""

from __future__ import annotations

import html
import logging
from contextlib import asynccontextmanager
from uuid import UUID

from fastapi import FastAPI, Header, HTTPException, Request
from fastapi.responses import HTMLResponse, JSONResponse
from telegram import Update
from telegram.constants import ParseMode
from telegram.ext import Application

from trustbot.agent.orchestrator import TrustBotOrchestrator
from trustbot.bot.cards import build_escrow_card
from trustbot.bot.handlers import TrustBotHandlers
from trustbot.config import Settings, get_settings
from trustbot.db.store import EscrowStore, create_store
from trustbot.models import EscrowError, EscrowStatus
from trustbot.payments.paystack import verify_paystack_signature

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s [%(name)s] %(message)s",
)
logger = logging.getLogger(__name__)


def _render_checkout_html(
    *,
    escrow_id: str,
    item: str,
    amount_display: str,
    status: str,
    already_funded: bool,
) -> str:
    safe_item = html.escape(item)
    safe_amount = html.escape(amount_display)
    safe_status = html.escape(status)
    button_block = (
        '<div class="badge ok">✅ Escrow already funded — return to Telegram.</div>'
        if already_funded
        else (
            f'<form method="POST" action="/pay/{escrow_id}/confirm">'
            '<button type="submit">Pay Escrow Now (Demo Checkout)</button>'
            "</form>"
        )
    )
    return f"""<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>TrustBot Checkout</title>
  <style>
    body {{
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: #0f172a; color: #f8fafc; margin: 0;
      min-height: 100vh; display: flex; align-items: center; justify-content: center;
    }}
    .card {{
      background: #1e293b; border: 1px solid #334155; border-radius: 16px;
      padding: 2rem; max-width: 420px; width: 92%; box-shadow: 0 20px 50px rgba(0,0,0,.35);
    }}
    h1 {{ margin: 0 0 .5rem; font-size: 1.4rem; }}
    .meta {{ color: #94a3b8; font-size: .9rem; margin-bottom: 1.25rem; }}
    .row {{ display: flex; justify-content: space-between; margin: .7rem 0; }}
    .amount {{ font-size: 1.5rem; font-weight: 700; color: #38bdf8; margin: 1rem 0; }}
    button {{
      width: 100%; padding: .9rem 1rem; border: 0; border-radius: 10px;
      background: #22c55e; color: #052e16; font-weight: 700; font-size: 1rem; cursor: pointer;
    }}
    button:hover {{ background: #16a34a; }}
    .badge {{ padding: .85rem; border-radius: 10px; text-align: center; font-weight: 600; }}
    .ok {{ background: rgba(34,197,94,.18); color: #86efac; }}
  </style>
</head>
<body>
  <div class="card">
    <h1>🛡 TrustBot Escrow Checkout</h1>
    <div class="meta">1-Click Mock Checkout (Hackathon Demo Mode)</div>
    <div class="row"><span>Item</span><strong>{safe_item}</strong></div>
    <div class="row"><span>Status</span><strong>{safe_status}</strong></div>
    <div class="amount">{safe_amount}</div>
    {button_block}
  </div>
</body>
</html>"""


async def _notify_funded(bot_app: Application | None, store: EscrowStore, escrow_id: UUID) -> None:
    if not bot_app:
        return
    escrow = await store.get_escrow_by_id(escrow_id)
    if not escrow:
        return
    try:
        text, markup = build_escrow_card(escrow)
        await bot_app.bot.send_message(
            chat_id=escrow.chat_id,
            text=f"💳 <b>Payment verified! Escrow is now funded.</b>\n\n{text}",
            parse_mode=ParseMode.HTML,
            reply_markup=markup,
            disable_web_page_preview=True,
        )
    except Exception as exc:
        logger.warning("Failed to notify Telegram chat %s: %s", escrow.chat_id, exc)


def create_app(
    *,
    settings: Settings | None = None,
    store: EscrowStore | None = None,
    enable_bot: bool = True,
) -> FastAPI:
    """Create the FastAPI app (accepts overrides for clean unit/integration testing)."""
    cfg = settings or get_settings()
    repo = store or create_store(cfg)

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        await repo.init()
        app.state.store = repo
        app.state.settings = cfg
        app.state.bot_app = None

        if enable_bot and cfg.telegram_bot_token:
            orchestrator = TrustBotOrchestrator(cfg, repo)
            handlers = TrustBotHandlers(settings=cfg, store=repo, orchestrator=orchestrator)
            bot_app = Application.builder().token(cfg.telegram_bot_token).build()
            handlers.register(bot_app)
            await bot_app.initialize()
            await bot_app.start()
            app.state.bot_app = bot_app

            if cfg.polling:
                if bot_app.updater:
                    await bot_app.updater.start_polling(drop_pending_updates=True)
                    logger.info("TrustBot started in POLLING mode.")
            elif cfg.webhook_url:
                webhook_target = f"{cfg.webhook_url}/telegram/webhook"
                await bot_app.bot.set_webhook(
                    url=webhook_target,
                    secret_token=cfg.webhook_secret or None,
                    drop_pending_updates=True,
                )
                logger.info("TrustBot registered webhook at %s", webhook_target)
        elif enable_bot:
            logger.warning(
                "TELEGRAM_BOT_TOKEN is not set; HTTP server running without active Telegram bot."
            )

        yield

        bot_app = app.state.bot_app
        if bot_app is not None:
            if cfg.polling and bot_app.updater and bot_app.updater.running:
                await bot_app.updater.stop()
            await bot_app.stop()
            await bot_app.shutdown()
        await repo.close()

    app = FastAPI(
        title="TrustBot Escrow API",
        version="1.0.0",
        lifespan=lifespan,
    )
    app.state.store = repo
    app.state.settings = cfg
    app.state.bot_app = None

    @app.get("/health")
    async def health() -> dict:
        return {
            "status": "ok",
            "mode": "polling" if cfg.polling else "webhook",
            "mock_db": cfg.use_mock_db,
            "paystack_configured": cfg.has_paystack,
        }

    @app.post("/telegram/webhook")
    async def telegram_webhook(
        request: Request,
        x_telegram_bot_api_secret_token: str | None = Header(default=None),
    ) -> JSONResponse:
        if cfg.webhook_secret and x_telegram_bot_api_secret_token != cfg.webhook_secret:
            raise HTTPException(status_code=401, detail="Invalid Telegram webhook secret.")
        bot_app: Application | None = app.state.bot_app
        if bot_app is None:
            raise HTTPException(status_code=503, detail="Telegram bot not initialized.")
        payload = await request.json()
        update = Update.de_json(payload, bot_app.bot)
        await bot_app.process_update(update)
        return JSONResponse({"ok": True})

    @app.post("/webhooks/paystack")
    async def paystack_webhook(
        request: Request,
        x_paystack_signature: str | None = Header(default=None),
    ) -> JSONResponse:
        raw_body = await request.body()
        if not verify_paystack_signature(
            raw_body, x_paystack_signature, cfg.paystack_secret_key
        ):
            raise HTTPException(status_code=401, detail="Invalid Paystack signature.")

        payload = await request.json()
        if payload.get("event") != "charge.success":
            return JSONResponse({"ok": True, "ignored": True})

        data = payload.get("data") or {}
        reference = data.get("reference")
        metadata = data.get("metadata") or {}
        escrow_id_raw = metadata.get("escrow_id")

        escrow = None
        if reference:
            escrow = await repo.get_escrow_by_payment_reference(str(reference))
        if not escrow and escrow_id_raw:
            try:
                escrow = await repo.get_escrow_by_id(UUID(str(escrow_id_raw)))
            except ValueError:
                escrow = None

        if not escrow:
            return JSONResponse({"ok": False, "error": "Escrow not found"}, status_code=404)

        try:
            updated = await repo.mark_funded(
                escrow_id=escrow.id,
                actor_id=None,
                reference=str(reference) if reference else escrow.payment_reference,
                source="paystack_webhook",
            )
            await _notify_funded(app.state.bot_app, repo, updated.id)
            return JSONResponse({"ok": True, "status": updated.status.value})
        except EscrowError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.get("/pay/{escrow_id}", response_class=HTMLResponse)
    async def mock_checkout_page(escrow_id: UUID) -> HTMLResponse:
        escrow = await repo.get_escrow_by_id(escrow_id)
        if not escrow:
            raise HTTPException(status_code=404, detail="Escrow not found.")
        already_funded = escrow.status not in {
            EscrowStatus.DRAFTING,
            EscrowStatus.AWAITING_AGREEMENT,
            EscrowStatus.AWAITING_PAYMENT,
        }
        return HTMLResponse(
            _render_checkout_html(
                escrow_id=str(escrow.id),
                item=escrow.item_description,
                amount_display=escrow.formatted_amount,
                status=escrow.status.value,
                already_funded=already_funded,
            )
        )

    @app.post("/pay/{escrow_id}/confirm", response_class=HTMLResponse)
    async def mock_checkout_confirm(escrow_id: UUID) -> HTMLResponse:
        escrow = await repo.get_escrow_by_id(escrow_id)
        if not escrow:
            raise HTTPException(status_code=404, detail="Escrow not found.")
        try:
            updated = await repo.mark_funded(
                escrow_id=escrow.id,
                actor_id=None,
                reference=escrow.payment_reference or f"MOCK-{str(escrow.id).split('-')[0].upper()}",
                source="mock_checkout",
            )
        except EscrowError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

        await _notify_funded(app.state.bot_app, repo, updated.id)
        return HTMLResponse(
            _render_checkout_html(
                escrow_id=str(updated.id),
                item=updated.item_description,
                amount_display=updated.formatted_amount,
                status=updated.status.value,
                already_funded=True,
            )
        )

    return app


app = create_app()
