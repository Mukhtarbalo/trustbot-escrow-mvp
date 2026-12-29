"""Strict typed PydanticAI tools enforcing the TrustBot state machine."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Literal

from pydantic import BaseModel, Field
from pydantic_ai import Agent, RunContext

from trustbot.config import Settings
from trustbot.db.store import EscrowStore
from trustbot.models import Dispute, DisputeVerdict, Escrow, EscrowError
from trustbot.payments.paystack import create_payment_link


class ToolOutcome(BaseModel):
    """Structured side-effects captured during an agent turn for card rendering."""

    escrow: Escrow | None = None
    dispute: Dispute | None = None
    card_type: Literal["draft", "payment", "shipped", "dispute", "verdict"] | None = None
    note: str | None = None


@dataclass
class AgentDeps:
    """Dependency container injected into every PydanticAI tool call."""

    store: EscrowStore
    settings: Settings
    chat_id: int
    actor_id: int | None
    evidence_urls: list[str] = field(default_factory=list)
    outcomes: list[ToolOutcome] = field(default_factory=list)


class EscrowDraftInput(BaseModel):
    item_description: str = Field(..., min_length=2, max_length=300)
    amount_kobo: int = Field(..., gt=0, description="Total escrow amount in kobo (1 NGN = 100 kobo).")
    currency: str = Field(default="NGN", min_length=3, max_length=3)
    agreed_conditions: list[str] = Field(
        default_factory=list,
        description="Concrete, verifiable conditions the item/service must satisfy.",
    )
    delivery_deadline: str | None = Field(
        default=None, description="Optional delivery deadline in plain text or ISO date."
    )


class ShippedInput(BaseModel):
    tracking_note: str = Field(..., min_length=2, max_length=300)


class OpenDisputeInput(BaseModel):
    reason: str = Field(..., min_length=3, max_length=500)
    evidence_urls: list[str] = Field(default_factory=list)


class DisputeResolutionInput(BaseModel):
    verdict: DisputeVerdict
    refund_percent: int = Field(
        ...,
        ge=0,
        le=100,
        description="0 for RELEASE_TO_SELLER, 100 for FULL_REFUND, 1-99 for PARTIAL_REFUND.",
    )
    reasoning: str = Field(
        ...,
        min_length=10,
        max_length=600,
        description="Concise neutral 2-3 sentence explanation referencing agreed conditions and evidence.",
    )


def register_tools(agent: Agent[AgentDeps, str]) -> None:
    """Register all 5 required TrustBot tools on a PydanticAI Agent."""

    @agent.tool
    async def create_or_update_escrow(
        ctx: RunContext[AgentDeps], data: EscrowDraftInput
    ) -> dict:
        """Create or update the active escrow draft in DRAFTING/AWAITING_AGREEMENT state."""
        deps = ctx.deps
        try:
            escrow, created = await deps.store.create_or_update_escrow(
                chat_id=deps.chat_id,
                actor_id=deps.actor_id,
                item_description=data.item_description,
                amount_kobo=data.amount_kobo,
                currency=data.currency,
                agreed_conditions=data.agreed_conditions,
                delivery_deadline=data.delivery_deadline,
            )
        except EscrowError as exc:
            return {"ok": False, "error": str(exc)}

        deps.outcomes.append(
            ToolOutcome(
                escrow=escrow,
                card_type="draft",
                note="Escrow draft created." if created else "Escrow draft updated (agreements reset).",
            )
        )
        return {
            "ok": True,
            "created": created,
            "escrow_id": str(escrow.id),
            "status": escrow.status.value,
            "item_description": escrow.item_description,
            "amount_kobo": escrow.amount_kobo,
            "currency": escrow.currency,
            "agreed_conditions": escrow.agreed_conditions,
        }

    @agent.tool
    async def generate_payment_link(ctx: RunContext[AgentDeps]) -> dict:
        """Generate a Paystack test payment URL (or /pay/{escrow_id} fallback) and log PAYMENT_LINK_GENERATED."""
        deps = ctx.deps
        escrow = await deps.store.get_active_escrow(deps.chat_id)
        if not escrow:
            return {"ok": False, "error": "No active escrow found for this chat."}

        buyer_email: str | None = None
        if escrow.buyer_id is not None:
            buyer = await deps.store.get_user(escrow.buyer_id)
            if buyer:
                buyer_email = buyer.email

        link = await create_payment_link(
            escrow=escrow, settings=deps.settings, buyer_email=buyer_email
        )
        try:
            updated = await deps.store.save_payment_link(
                escrow_id=escrow.id,
                actor_id=deps.actor_id,
                reference=link.reference,
                payment_url=link.url,
                mode=link.mode,
            )
        except EscrowError as exc:
            return {"ok": False, "error": str(exc)}

        deps.outcomes.append(
            ToolOutcome(escrow=updated, card_type="payment", note=f"Payment link ready ({link.mode}).")
        )
        return {
            "ok": True,
            "escrow_id": str(updated.id),
            "payment_url": link.url,
            "reference": link.reference,
            "mode": link.mode,
        }

    @agent.tool
    async def mark_as_shipped(ctx: RunContext[AgentDeps], data: ShippedInput) -> dict:
        """Record tracking note / courier name and transition escrow from FUNDED -> IN_DELIVERY."""
        deps = ctx.deps
        escrow = await deps.store.get_active_escrow(deps.chat_id)
        if not escrow:
            return {"ok": False, "error": "No active escrow found for this chat."}
        try:
            updated = await deps.store.mark_shipped(
                escrow_id=escrow.id,
                actor_id=deps.actor_id,
                tracking_note=data.tracking_note,
            )
        except EscrowError as exc:
            return {"ok": False, "error": str(exc)}

        deps.outcomes.append(
            ToolOutcome(escrow=updated, card_type="shipped", note=f"Shipped: {updated.tracking_note}")
        )
        return {
            "ok": True,
            "escrow_id": str(updated.id),
            "status": updated.status.value,
            "tracking_note": updated.tracking_note,
        }

    @agent.tool
    async def open_dispute(ctx: RunContext[AgentDeps], data: OpenDisputeInput) -> dict:
        """Move escrow to DISPUTED and save reason + evidence file URLs."""
        deps = ctx.deps
        escrow = await deps.store.get_active_escrow(deps.chat_id)
        if not escrow:
            return {"ok": False, "error": "No active escrow found for this chat."}

        merged_evidence = list(dict.fromkeys([*deps.evidence_urls, *data.evidence_urls]))
        try:
            updated_escrow, dispute = await deps.store.open_dispute(
                escrow_id=escrow.id,
                actor_id=deps.actor_id,
                reason=data.reason,
                evidence_urls=merged_evidence,
            )
        except EscrowError as exc:
            return {"ok": False, "error": str(exc)}

        deps.outcomes.append(
            ToolOutcome(escrow=updated_escrow, dispute=dispute, card_type="dispute", note=dispute.reason)
        )
        return {
            "ok": True,
            "escrow_id": str(updated_escrow.id),
            "dispute_id": str(dispute.id),
            "status": updated_escrow.status.value,
            "reason": dispute.reason,
        }

    @agent.tool
    async def propose_dispute_resolution(
        ctx: RunContext[AgentDeps], data: DisputeResolutionInput
    ) -> dict:
        """Propose a neutral multimodal dispute verdict after reviewing evidence vs agreed conditions."""
        deps = ctx.deps
        escrow = await deps.store.get_active_escrow(deps.chat_id)
        if not escrow:
            return {"ok": False, "error": "No active escrow found for this chat."}

        try:
            updated_escrow, dispute = await deps.store.propose_dispute_resolution(
                escrow_id=escrow.id,
                actor_id=deps.actor_id,
                verdict=data.verdict,
                refund_percent=data.refund_percent,
                reasoning=data.reasoning,
                evidence_urls=deps.evidence_urls,
            )
        except EscrowError as exc:
            return {"ok": False, "error": str(exc)}

        deps.outcomes.append(
            ToolOutcome(
                escrow=updated_escrow,
                dispute=dispute,
                card_type="verdict",
                note=f"Verdict: {data.verdict.value} ({dispute.refund_percent}% refund).",
            )
        )
        return {
            "ok": True,
            "escrow_id": str(updated_escrow.id),
            "dispute_id": str(dispute.id),
            "verdict": data.verdict.value,
            "refund_percent": dispute.refund_percent,
            "reasoning": dispute.ai_reasoning,
        }
