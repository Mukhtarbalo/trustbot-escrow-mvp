"""Core domain models and state machine definitions for TrustBot."""

from __future__ import annotations

from datetime import datetime, timezone
from enum import Enum
from typing import Any
from uuid import UUID, uuid4

from pydantic import BaseModel, Field


def utc_now() -> datetime:
    return datetime.now(timezone.utc)


class EscrowStatus(str, Enum):
    """Exact escrow state machine enforced across DB and tool layers."""

    DRAFTING = "DRAFTING"
    AWAITING_AGREEMENT = "AWAITING_AGREEMENT"
    AWAITING_PAYMENT = "AWAITING_PAYMENT"
    FUNDED = "FUNDED"
    IN_DELIVERY = "IN_DELIVERY"
    DISPUTED = "DISPUTED"
    RELEASED = "RELEASED"
    REFUNDED = "REFUNDED"


class DisputeVerdict(str, Enum):
    FULL_REFUND = "FULL_REFUND"
    PARTIAL_REFUND = "PARTIAL_REFUND"
    RELEASE_TO_SELLER = "RELEASE_TO_SELLER"


TERMINAL_STATUSES: frozenset[EscrowStatus] = frozenset(
    {EscrowStatus.RELEASED, EscrowStatus.REFUNDED}
)

ACTIVE_DISPUTE_ELIGIBLE_STATUSES: frozenset[EscrowStatus] = frozenset(
    {EscrowStatus.FUNDED, EscrowStatus.IN_DELIVERY, EscrowStatus.DISPUTED}
)

# Allowed explicit transitions. LLM plain text can never trigger FUNDED/RELEASED/REFUNDED directly.
ALLOWED_TRANSITIONS: dict[EscrowStatus, frozenset[EscrowStatus]] = {
    EscrowStatus.DRAFTING: frozenset(
        {EscrowStatus.DRAFTING, EscrowStatus.AWAITING_AGREEMENT}
    ),
    EscrowStatus.AWAITING_AGREEMENT: frozenset(
        {EscrowStatus.DRAFTING, EscrowStatus.AWAITING_AGREEMENT, EscrowStatus.AWAITING_PAYMENT}
    ),
    EscrowStatus.AWAITING_PAYMENT: frozenset(
        {EscrowStatus.AWAITING_PAYMENT, EscrowStatus.FUNDED}
    ),
    EscrowStatus.FUNDED: frozenset(
        {EscrowStatus.IN_DELIVERY, EscrowStatus.DISPUTED, EscrowStatus.RELEASED}
    ),
    EscrowStatus.IN_DELIVERY: frozenset(
        {EscrowStatus.DISPUTED, EscrowStatus.RELEASED}
    ),
    EscrowStatus.DISPUTED: frozenset(
        {EscrowStatus.DISPUTED, EscrowStatus.RELEASED, EscrowStatus.REFUNDED}
    ),
    EscrowStatus.RELEASED: frozenset(),
    EscrowStatus.REFUNDED: frozenset(),
}


class User(BaseModel):
    telegram_user_id: int
    username: str | None = None
    first_name: str | None = None
    email: str | None = None
    created_at: datetime = Field(default_factory=utc_now)
    updated_at: datetime = Field(default_factory=utc_now)


class Escrow(BaseModel):
    id: UUID = Field(default_factory=uuid4)
    chat_id: int
    status: EscrowStatus = EscrowStatus.AWAITING_AGREEMENT
    buyer_id: int | None = None
    seller_id: int | None = None
    buyer_agreed: bool = False
    seller_agreed: bool = False
    item_description: str
    amount_kobo: int = Field(gt=0)
    currency: str = "NGN"
    agreed_conditions: list[str] = Field(default_factory=list)
    delivery_deadline: str | None = None
    tracking_note: str | None = None
    payment_reference: str | None = None
    payment_url: str | None = None
    card_message_id: int | None = None
    created_at: datetime = Field(default_factory=utc_now)
    updated_at: datetime = Field(default_factory=utc_now)

    @property
    def is_terminal(self) -> bool:
        return self.status in TERMINAL_STATUSES

    @property
    def formatted_amount(self) -> str:
        major = self.amount_kobo / 100
        symbol = "₦" if self.currency.upper() == "NGN" else f"{self.currency.upper()} "
        return f"{symbol}{major:,.2f}"


class Dispute(BaseModel):
    id: UUID = Field(default_factory=uuid4)
    escrow_id: UUID
    opened_by: int | None = None
    reason: str
    evidence_urls: list[str] = Field(default_factory=list)
    ai_verdict: DisputeVerdict | None = None
    refund_percent: int | None = Field(default=None, ge=0, le=100)
    ai_reasoning: str | None = None
    buyer_accepted: bool = False
    seller_accepted: bool = False
    escalated_to_human: bool = False
    resolved_at: datetime | None = None
    created_at: datetime = Field(default_factory=utc_now)
    updated_at: datetime = Field(default_factory=utc_now)


class EscrowEvent(BaseModel):
    id: int = 0
    escrow_id: UUID
    event_type: str
    actor_id: int | None = None
    payload: dict[str, Any] = Field(default_factory=dict)
    created_at: datetime = Field(default_factory=utc_now)


class ChatMessage(BaseModel):
    """Single entry in the per-chat sliding-window transcript."""

    sender_id: int | None = None
    sender_name: str
    role: str = "user"  # "user" | "assistant"
    text: str
    has_photo: bool = False
    timestamp: datetime = Field(default_factory=utc_now)


class EscrowError(Exception):
    """Domain error for invalid transitions or unauthorized actions."""
