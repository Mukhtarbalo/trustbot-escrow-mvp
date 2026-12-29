"""Sliding-window orchestrator with multimodal dispute handling using PydanticAI."""

from __future__ import annotations

import logging
import os
from dataclasses import dataclass

from pydantic_ai import Agent, BinaryContent
from pydantic_ai.models.google import GoogleModel
from pydantic_ai.providers.google import GoogleProvider

from trustbot.agent.system_prompt import SYSTEM_PROMPT
from trustbot.agent.tools import AgentDeps, ToolOutcome, register_tools
from trustbot.config import Settings
from trustbot.db.store import EscrowStore
from trustbot.models import ChatMessage, Dispute, Escrow

logger = logging.getLogger(__name__)


@dataclass
class AgentTurnResult:
    reply_text: str
    outcomes: list[ToolOutcome]


def _format_transcript(history: list[ChatMessage]) -> str:
    if not history:
        return "(no prior messages)"
    lines = []
    for msg in history:
        tag = " [PHOTO]" if msg.has_photo else ""
        lines.append(f"- {msg.sender_name} ({msg.role}){tag}: {msg.text}")
    return "\n".join(lines)


def _format_escrow_snapshot(escrow: Escrow | None, dispute: Dispute | None) -> str:
    if not escrow:
        return "Active escrow: NONE"
    conditions = (
        "\n".join(f"  * {c}" for c in escrow.agreed_conditions)
        if escrow.agreed_conditions
        else "  * (none specified yet)"
    )
    parts = [
        f"Active escrow ID: {escrow.id}",
        f"Status: {escrow.status.value}",
        f"Item: {escrow.item_description}",
        f"Amount: {escrow.formatted_amount} ({escrow.amount_kobo} kobo)",
        f"Buyer ID: {escrow.buyer_id} (agreed={escrow.buyer_agreed})",
        f"Seller ID: {escrow.seller_id} (agreed={escrow.seller_agreed})",
        f"Agreed conditions:\n{conditions}",
    ]
    if escrow.delivery_deadline:
        parts.append(f"Delivery deadline: {escrow.delivery_deadline}")
    if escrow.tracking_note:
        parts.append(f"Tracking note: {escrow.tracking_note}")
    if dispute:
        parts.append(f"Dispute reason: {dispute.reason}")
        if dispute.ai_verdict:
            parts.append(
                f"Last AI verdict: {dispute.ai_verdict.value} ({dispute.refund_percent}% refund)"
            )
    return "\n".join(parts)


class TrustBotOrchestrator:
    """Runs PydanticAI text and multimodal dispute turns with graceful fallbacks."""

    def __init__(self, settings: Settings, store: EscrowStore) -> None:
        self._settings = settings
        self._store = store
        self._agent: Agent[AgentDeps, str] | None = None

        if settings.has_gemini:
            # Pass GoogleModel + GoogleProvider directly so pydantic-ai v2.x works with any Gemini model name.
            os.environ.setdefault("GOOGLE_API_KEY", settings.google_api_key)
            os.environ.setdefault("GEMINI_API_KEY", settings.google_api_key)
            provider = GoogleProvider(api_key=settings.google_api_key)
            model = GoogleModel(settings.gemini_model, provider=provider)
            agent: Agent[AgentDeps, str] = Agent(
                model,
                deps_type=AgentDeps,
                system_prompt=SYSTEM_PROMPT,
                retries=2,
            )
            register_tools(agent)
            self._agent = agent
            logger.info("Initialized PydanticAI agent with GoogleModel(%s)", settings.gemini_model)
        else:
            logger.warning(
                "No Gemini API key configured; agent turns will return a configuration notice."
            )

    async def handle_text_message(
        self,
        *,
        chat_id: int,
        actor_id: int | None,
        sender_name: str,
        text: str,
    ) -> AgentTurnResult:
        """Process a group chat text message using the last 20 messages as context."""
        self._store.append_chat_message(
            chat_id,
            ChatMessage(sender_id=actor_id, sender_name=sender_name, role="user", text=text),
        )
        if not self._agent:
            return AgentTurnResult(
                reply_text=(
                    "⚠️ TrustBot AI is missing `GOOGLE_API_KEY` / `GEMINI_API_KEY`. "
                    "Add it to `.env` to enable autonomous escrow drafting and dispute mediation."
                ),
                outcomes=[],
            )

        escrow = await self._store.get_active_escrow(chat_id)
        dispute = await self._store.get_latest_dispute(escrow.id) if escrow else None
        history = self._store.get_chat_history(chat_id, limit=20)

        prompt = (
            f"{_format_escrow_snapshot(escrow, dispute)}\n\n"
            f"Recent chat history (last {len(history)} messages):\n"
            f"{_format_transcript(history)}\n\n"
            f"Latest message from {sender_name}: {text}\n"
            "Decide whether a tool call is appropriate. Remember: never claim funds are FUNDED/RELEASED/REFUNDED from text alone."
        )

        deps = AgentDeps(
            store=self._store,
            settings=self._settings,
            chat_id=chat_id,
            actor_id=actor_id,
        )
        try:
            result = await self._agent.run(prompt, deps=deps)
            reply = (result.output or "").strip()
            if reply:
                self._store.append_chat_message(
                    chat_id,
                    ChatMessage(sender_name="TrustBot", role="assistant", text=reply),
                )
            return AgentTurnResult(reply_text=reply, outcomes=deps.outcomes)
        except Exception as exc:
            logger.exception("PydanticAI text turn failed: %s", exc)
            return AgentTurnResult(
                reply_text="⚠️ I hit a temporary AI hiccup processing that message. Please try again.",
                outcomes=deps.outcomes,
            )

    async def handle_dispute_photo(
        self,
        *,
        chat_id: int,
        actor_id: int | None,
        sender_name: str,
        caption: str,
        image_bytes: bytes,
        media_type: str = "image/jpeg",
        evidence_url: str | None = None,
    ) -> AgentTurnResult:
        """Analyze a dispute evidence photo with Gemini and propose a verdict via tool call."""
        note_text = caption.strip() or "(photo evidence submitted)"
        self._store.append_chat_message(
            chat_id,
            ChatMessage(
                sender_id=actor_id,
                sender_name=sender_name,
                role="user",
                text=note_text,
                has_photo=True,
            ),
        )
        if not self._agent:
            return AgentTurnResult(
                reply_text=(
                    "⚠️ TrustBot AI is missing `GOOGLE_API_KEY` / `GEMINI_API_KEY`, "
                    "so I cannot analyze the dispute photo yet."
                ),
                outcomes=[],
            )

        escrow = await self._store.get_active_escrow(chat_id)
        if not escrow:
            return AgentTurnResult(reply_text="", outcomes=[])
        dispute = await self._store.get_latest_dispute(escrow.id)
        history = self._store.get_chat_history(chat_id, limit=15)

        text_prompt = (
            "MULTIMODAL DISPUTE MEDIATION REQUEST\n"
            f"{_format_escrow_snapshot(escrow, dispute)}\n\n"
            f"Evidence submitted by {sender_name} with caption: {note_text}\n\n"
            f"Recent chat history (last {len(history)} messages):\n"
            f"{_format_transcript(history)}\n\n"
            "Inspect the attached photo carefully against `agreed_conditions` and the chat history. "
            "You MUST call `propose_dispute_resolution` with a fair verdict "
            "(FULL_REFUND, PARTIAL_REFUND, or RELEASE_TO_SELLER), refund_percent, "
            "and a concise neutral 2-3 sentence reasoning."
        )

        deps = AgentDeps(
            store=self._store,
            settings=self._settings,
            chat_id=chat_id,
            actor_id=actor_id,
            evidence_urls=[evidence_url] if evidence_url else [],
        )
        try:
            result = await self._agent.run(
                [text_prompt, BinaryContent(data=image_bytes, media_type=media_type)],
                deps=deps,
            )
            reply = (result.output or "").strip()
            if reply:
                self._store.append_chat_message(
                    chat_id,
                    ChatMessage(sender_name="TrustBot", role="assistant", text=reply),
                )
            return AgentTurnResult(reply_text=reply, outcomes=deps.outcomes)
        except Exception as exc:
            logger.exception("PydanticAI multimodal dispute turn failed: %s", exc)
            return AgentTurnResult(
                reply_text="⚠️ Could not analyze the evidence photo right now. Please resend or try again.",
                outcomes=deps.outcomes,
            )
