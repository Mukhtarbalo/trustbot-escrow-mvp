"""Telegram bot handlers for commands, group chat messages, dispute photos, and callbacks."""

from __future__ import annotations

import logging
from uuid import UUID

from telegram import Update
from telegram.constants import ChatType, ParseMode
from telegram.error import TelegramError
from telegram.ext import (
    Application,
    CallbackQueryHandler,
    CommandHandler,
    ContextTypes,
    MessageHandler,
    filters,
)

from trustbot.agent.orchestrator import TrustBotOrchestrator
from trustbot.bot.cards import build_escrow_card, build_verdict_card
from trustbot.config import Settings
from trustbot.db.store import EscrowStore
from trustbot.models import ACTIVE_DISPUTE_ELIGIBLE_STATUSES, EscrowError, EscrowStatus
from trustbot.payments.paystack import create_payment_link

logger = logging.getLogger(__name__)


class TrustBotHandlers:
    """Binds TrustBot domain logic to python-telegram-bot handlers."""

    def __init__(
        self,
        *,
        settings: Settings,
        store: EscrowStore,
        orchestrator: TrustBotOrchestrator,
    ) -> None:
        self._settings = settings
        self._store = store
        self._orchestrator = orchestrator

    async def _remember_user(self, update: Update) -> int | None:
        user = update.effective_user
        if not user:
            return None
        try:
            await self._store.upsert_user(
                telegram_user_id=user.id,
                username=user.username,
                first_name=user.first_name,
            )
        except Exception as exc:
            logger.warning("Failed to upsert user %s: %s", user.id, exc)
        return user.id

    async def _safe_reply_html(
        self,
        update: Update,
        text: str,
        reply_markup=None,
    ) -> int | None:
        message = update.effective_message
        if not message or not text:
            return None
        try:
            sent = await message.reply_text(
                text,
                parse_mode=ParseMode.HTML,
                reply_markup=reply_markup,
                disable_web_page_preview=True,
            )
            return sent.message_id
        except TelegramError as exc:
            logger.warning("Telegram reply failed: %s", exc)
            return None

    async def cmd_start(self, update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
        await self._remember_user(update)
        chat = update.effective_chat
        if not chat:
            return
        if chat.type == ChatType.PRIVATE:
            await self._safe_reply_html(
                update,
                "👋 <b>Hi, I'm TrustBot!</b>\n\n"
                "I'm an autonomous AI escrow officer &amp; dispute mediator.\n"
                "Add me to a <b>Telegram group chat</b> with your Buyer and Seller, "
                "then describe your deal naturally (item, price in NGN, and conditions).",
            )
            return

        await self._safe_reply_html(
            update,
            "🛡 <b>TrustBot is active in this group!</b>\n\n"
            "Just chat naturally about your deal — item, price, and conditions — "
            "and I'll draft a neutral escrow card for both parties to agree on.\n\n"
            "<b>Commands:</b>\n"
            "• /status — Current escrow card + last 5 events\n"
            "• /demo_pay — Simulate verified Paystack funding (demo mode)\n"
            "• /reset — Clear the active escrow and start fresh",
        )

    async def cmd_status(self, update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
        await self._remember_user(update)
        chat = update.effective_chat
        if not chat:
            return
        escrow = await self._store.get_latest_escrow(chat.id)
        if not escrow:
            await self._safe_reply_html(
                update,
                "No escrow found in this chat yet. Describe a deal (item, price, conditions) to begin!",
            )
            return
        dispute = await self._store.get_latest_dispute(escrow.id)
        events = await self._store.list_recent_events(escrow.id, limit=5)
        text, markup = build_escrow_card(escrow, dispute=dispute, events=events)
        await self._safe_reply_html(update, text, reply_markup=markup)

    async def cmd_demo_pay(self, update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
        actor_id = await self._remember_user(update)
        chat = update.effective_chat
        if not chat:
            return
        escrow = await self._store.get_active_escrow(chat.id)
        if not escrow:
            await self._safe_reply_html(update, "No active escrow to fund.")
            return
        if escrow.status != EscrowStatus.AWAITING_PAYMENT:
            await self._safe_reply_html(
                update,
                f"Cannot simulate payment while escrow is <b>{escrow.status.value}</b>. "
                "Both Buyer and Seller must click Agree first.",
            )
            return

        ref = escrow.payment_reference or f"DEMO-{str(escrow.id).split('-')[0].upper()}"
        updated = await self._store.mark_funded(
            escrow_id=escrow.id,
            actor_id=actor_id,
            reference=ref,
            source="demo_pay",
        )
        text, markup = build_escrow_card(updated)
        await self._safe_reply_html(
            update,
            f"💸 <b>Simulated verified Paystack webhook!</b>\n\n{text}",
            reply_markup=markup,
        )

    async def cmd_reset(self, update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
        await self._remember_user(update)
        chat = update.effective_chat
        if not chat:
            return
        removed = await self._store.reset_chat_escrow(chat.id)
        msg = (
            "♻️ Active escrow and chat context cleared. Ready for a fresh deal!"
            if removed
            else "♻️ Chat context cleared (no active escrow existed)."
        )
        await self._safe_reply_html(update, msg)

    async def on_text(self, update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
        actor_id = await self._remember_user(update)
        chat = update.effective_chat
        message = update.effective_message
        user = update.effective_user
        if not chat or not message or not message.text:
            return
        if chat.type == ChatType.PRIVATE:
            return

        sender_name = (
            f"@{user.username}" if user and user.username else (user.first_name if user else "User")
        )
        turn = await self._orchestrator.handle_text_message(
            chat_id=chat.id,
            actor_id=actor_id,
            sender_name=sender_name,
            text=message.text,
        )

        # Render any card generated by tool calls first.
        for outcome in turn.outcomes:
            if outcome.escrow:
                text, markup = build_escrow_card(
                    outcome.escrow, dispute=outcome.dispute
                )
                msg_id = await self._safe_reply_html(update, text, reply_markup=markup)
                if msg_id:
                    await self._store.set_card_message_id(outcome.escrow.id, msg_id)

        if turn.reply_text:
            await self._safe_reply_html(update, turn.reply_text)

    async def on_photo(self, update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
        actor_id = await self._remember_user(update)
        chat = update.effective_chat
        message = update.effective_message
        user = update.effective_user
        if not chat or not message or not message.photo:
            return

        escrow = await self._store.get_active_escrow(chat.id)
        if not escrow or escrow.status not in ACTIVE_DISPUTE_ELIGIBLE_STATUSES:
            return

        await self._safe_reply_html(
            update,
            "🔍 <i>Analyzing submitted photo evidence against the agreed escrow conditions...</i>",
        )

        try:
            largest = message.photo[-1]
            tg_file = await context.bot.get_file(largest.file_id)
            image_bytes = bytes(await tg_file.download_as_bytearray())
            evidence_url = tg_file.file_path or f"telegram://{largest.file_id}"
        except TelegramError as exc:
            logger.exception("Failed to download Telegram photo: %s", exc)
            await self._safe_reply_html(
                update, "⚠️ I couldn't download that photo from Telegram. Please resend it."
            )
            return

        sender_name = (
            f"@{user.username}" if user and user.username else (user.first_name if user else "User")
        )
        turn = await self._orchestrator.handle_dispute_photo(
            chat_id=chat.id,
            actor_id=actor_id,
            sender_name=sender_name,
            caption=message.caption or "",
            image_bytes=image_bytes,
            media_type="image/jpeg",
            evidence_url=evidence_url,
        )

        rendered_verdict = False
        for outcome in turn.outcomes:
            if outcome.card_type == "verdict" and outcome.escrow and outcome.dispute:
                rendered_verdict = True
                text, markup = build_verdict_card(outcome.escrow, outcome.dispute)
                await self._safe_reply_html(update, text, reply_markup=markup)
            elif outcome.escrow:
                text, markup = build_escrow_card(outcome.escrow, dispute=outcome.dispute)
                await self._safe_reply_html(update, text, reply_markup=markup)

        if not rendered_verdict and turn.reply_text:
            await self._safe_reply_html(update, turn.reply_text)

    async def on_callback(self, update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
        query = update.callback_query
        if not query or not query.data:
            return
        actor_id = await self._remember_user(update)
        if actor_id is None:
            await query.answer("Unable to identify user.", show_alert=True)
            return

        parts = query.data.split(":")
        action = parts[0]

        try:
            if action == "ag" and len(parts) == 3:
                role = "buyer" if parts[1] == "b" else "seller"
                escrow_id = UUID(parts[2])
                escrow, both_agreed = await self._store.record_party_agreement(
                    escrow_id=escrow_id, actor_id=actor_id, role=role
                )
                if both_agreed:
                    buyer_email = None
                    if escrow.buyer_id is not None:
                        buyer = await self._store.get_user(escrow.buyer_id)
                        buyer_email = buyer.email if buyer else None
                    link = await create_payment_link(
                        escrow=escrow, settings=self._settings, buyer_email=buyer_email
                    )
                    escrow = await self._store.save_payment_link(
                        escrow_id=escrow.id,
                        actor_id=actor_id,
                        reference=link.reference,
                        payment_url=link.url,
                        mode=link.mode,
                    )
                text, markup = build_escrow_card(escrow)
                await query.edit_message_text(
                    text,
                    parse_mode=ParseMode.HTML,
                    reply_markup=markup,
                    disable_web_page_preview=True,
                )
                await query.answer(
                    "Both agreed! Payment link ready." if both_agreed else f"{role.title()} agreement recorded."
                )
                return

            if action == "pay" and len(parts) == 2:
                escrow_id = UUID(parts[1])
                escrow = await self._store.get_escrow_by_id(escrow_id)
                if not escrow:
                    raise EscrowError("Escrow not found.")
                link = await create_payment_link(escrow=escrow, settings=self._settings)
                escrow = await self._store.save_payment_link(
                    escrow_id=escrow.id,
                    actor_id=actor_id,
                    reference=link.reference,
                    payment_url=link.url,
                    mode=link.mode,
                )
                text, markup = build_escrow_card(escrow)
                await query.edit_message_text(
                    text,
                    parse_mode=ParseMode.HTML,
                    reply_markup=markup,
                    disable_web_page_preview=True,
                )
                await query.answer("Payment link generated!")
                return

            if action == "rel" and len(parts) == 2:
                escrow_id = UUID(parts[1])
                escrow = await self._store.confirm_delivery_and_release(
                    escrow_id=escrow_id, actor_id=actor_id
                )
                text, markup = build_escrow_card(escrow)
                await query.edit_message_text(
                    text,
                    parse_mode=ParseMode.HTML,
                    reply_markup=markup,
                    disable_web_page_preview=True,
                )
                await query.answer("Delivery confirmed! Funds released to seller.")
                return

            if action == "dsp" and len(parts) == 2:
                escrow_id = UUID(parts[1])
                escrow, dispute = await self._store.open_dispute(
                    escrow_id=escrow_id,
                    actor_id=actor_id,
                    reason="Dispute opened via inline button.",
                )
                text, markup = build_escrow_card(escrow, dispute=dispute)
                await query.edit_message_text(
                    text,
                    parse_mode=ParseMode.HTML,
                    reply_markup=markup,
                    disable_web_page_preview=True,
                )
                await query.answer("Dispute opened. Upload photo evidence for AI review.")
                return

            if action == "acc" and len(parts) == 2:
                escrow_id = UUID(parts[1])
                escrow, dispute, both_accepted = await self._store.record_dispute_acceptance(
                    escrow_id=escrow_id, actor_id=actor_id
                )
                text, markup = (
                    build_escrow_card(escrow, dispute=dispute)
                    if both_accepted
                    else build_verdict_card(escrow, dispute)
                )
                await query.edit_message_text(
                    text,
                    parse_mode=ParseMode.HTML,
                    reply_markup=markup,
                    disable_web_page_preview=True,
                )
                await query.answer(
                    f"Resolution finalized: {escrow.status.value}!"
                    if both_accepted
                    else "Your acceptance was recorded. Waiting for the other party."
                )
                return

            if action == "esc" and len(parts) == 2:
                escrow_id = UUID(parts[1])
                escrow, dispute = await self._store.escalate_dispute(
                    escrow_id=escrow_id, actor_id=actor_id
                )
                text, markup = build_escrow_card(escrow, dispute=dispute)
                await query.edit_message_text(
                    text,
                    parse_mode=ParseMode.HTML,
                    reply_markup=markup,
                    disable_web_page_preview=True,
                )
                await query.answer("Escalated to a human arbitrator.", show_alert=True)
                return

            await query.answer("Unknown action.", show_alert=True)
        except EscrowError as exc:
            await query.answer(str(exc), show_alert=True)
        except Exception as exc:
            logger.exception("Callback handling error: %s", exc)
            await query.answer("Something went wrong. Please try again.", show_alert=True)

    def register(self, app: Application) -> None:
        app.add_handler(CommandHandler("start", self.cmd_start))
        app.add_handler(CommandHandler("status", self.cmd_status))
        app.add_handler(CommandHandler("demo_pay", self.cmd_demo_pay))
        app.add_handler(CommandHandler("reset", self.cmd_reset))
        app.add_handler(CallbackQueryHandler(self.on_callback))
        app.add_handler(MessageHandler(filters.PHOTO, self.on_photo))
        app.add_handler(MessageHandler(filters.TEXT & ~filters.COMMAND, self.on_text))
