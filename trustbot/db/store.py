"""Repository layer supporting both in-memory mock DB and PostgreSQL (asyncpg)."""

from __future__ import annotations

import json
import logging
from pathlib import Path
from typing import Any, Protocol
from uuid import UUID, uuid4

import asyncpg

from trustbot.config import Settings
from trustbot.models import (
    ALLOWED_TRANSITIONS,
    TERMINAL_STATUSES,
    ChatMessage,
    Dispute,
    DisputeVerdict,
    Escrow,
    EscrowError,
    EscrowEvent,
    EscrowStatus,
    User,
    utc_now,
)

logger = logging.getLogger(__name__)

SCHEMA_PATH = Path(__file__).with_name("schema.sql")


def assert_transition(current: EscrowStatus, target: EscrowStatus) -> None:
    """Enforce the strict escrow state machine on every status change."""
    allowed = ALLOWED_TRANSITIONS.get(current, frozenset())
    if target not in allowed:
        raise EscrowError(
            f"Invalid state transition: {current.value} -> {target.value}"
        )


class EscrowStore(Protocol):
    async def init(self) -> None: ...
    async def close(self) -> None: ...

    async def upsert_user(
        self,
        telegram_user_id: int,
        username: str | None = None,
        first_name: str | None = None,
        email: str | None = None,
    ) -> User: ...

    async def get_user(self, telegram_user_id: int) -> User | None: ...
    async def find_user_by_username(self, username: str) -> User | None: ...

    async def get_active_escrow(self, chat_id: int) -> Escrow | None: ...
    async def get_latest_escrow(self, chat_id: int) -> Escrow | None: ...
    async def get_escrow_by_id(self, escrow_id: UUID) -> Escrow | None: ...
    async def get_escrow_by_payment_reference(self, reference: str) -> Escrow | None: ...

    async def create_or_update_escrow(
        self,
        *,
        chat_id: int,
        actor_id: int | None,
        item_description: str,
        amount_kobo: int,
        currency: str = "NGN",
        agreed_conditions: list[str],
        delivery_deadline: str | None = None,
        buyer_id: int | None = None,
        seller_id: int | None = None,
    ) -> tuple[Escrow, bool]: ...

    async def set_card_message_id(self, escrow_id: UUID, message_id: int) -> None: ...

    async def record_party_agreement(
        self,
        *,
        escrow_id: UUID,
        actor_id: int,
        role: str,  # "buyer" | "seller"
    ) -> tuple[Escrow, bool]: ...

    async def save_payment_link(
        self,
        *,
        escrow_id: UUID,
        actor_id: int | None,
        reference: str,
        payment_url: str,
        mode: str,
    ) -> Escrow: ...

    async def mark_funded(
        self,
        *,
        escrow_id: UUID,
        actor_id: int | None,
        reference: str | None,
        source: str,
    ) -> Escrow: ...

    async def mark_shipped(
        self,
        *,
        escrow_id: UUID,
        actor_id: int | None,
        tracking_note: str,
    ) -> Escrow: ...

    async def confirm_delivery_and_release(
        self,
        *,
        escrow_id: UUID,
        actor_id: int,
    ) -> Escrow: ...

    async def open_dispute(
        self,
        *,
        escrow_id: UUID,
        actor_id: int | None,
        reason: str,
        evidence_urls: list[str] | None = None,
    ) -> tuple[Escrow, Dispute]: ...

    async def get_latest_dispute(self, escrow_id: UUID) -> Dispute | None: ...

    async def propose_dispute_resolution(
        self,
        *,
        escrow_id: UUID,
        actor_id: int | None,
        verdict: DisputeVerdict,
        refund_percent: int,
        reasoning: str,
        evidence_urls: list[str] | None = None,
    ) -> tuple[Escrow, Dispute]: ...

    async def record_dispute_acceptance(
        self,
        *,
        escrow_id: UUID,
        actor_id: int,
    ) -> tuple[Escrow, Dispute, bool]: ...

    async def escalate_dispute(
        self,
        *,
        escrow_id: UUID,
        actor_id: int,
    ) -> tuple[Escrow, Dispute]: ...

    async def reset_chat_escrow(self, chat_id: int) -> bool: ...

    async def log_event(
        self,
        escrow_id: UUID,
        event_type: str,
        actor_id: int | None = None,
        payload: dict[str, Any] | None = None,
    ) -> EscrowEvent: ...

    async def list_recent_events(
        self, escrow_id: UUID, limit: int = 5
    ) -> list[EscrowEvent]: ...

    def append_chat_message(self, chat_id: int, msg: ChatMessage) -> None: ...
    def get_chat_history(self, chat_id: int, limit: int = 20) -> list[ChatMessage]: ...
    def clear_chat_history(self, chat_id: int) -> None: ...


class _ChatHistoryMixin:
    """In-process sliding window transcript store (last 20 messages per chat)."""

    _max_history: int = 20

    def __init__(self) -> None:
        self._history: dict[int, list[ChatMessage]] = {}

    def append_chat_message(self, chat_id: int, msg: ChatMessage) -> None:
        bucket = self._history.setdefault(chat_id, [])
        bucket.append(msg)
        if len(bucket) > self._max_history:
            self._history[chat_id] = bucket[-self._max_history :]

    def get_chat_history(self, chat_id: int, limit: int = 20) -> list[ChatMessage]:
        bucket = self._history.get(chat_id, [])
        return list(bucket[-limit:])

    def clear_chat_history(self, chat_id: int) -> None:
        self._history.pop(chat_id, None)


class InMemoryEscrowStore(_ChatHistoryMixin):
    """Zero-latency in-memory adapter for instant hackathon demos and tests."""

    def __init__(self) -> None:
        super().__init__()
        self._users: dict[int, User] = {}
        self._escrows: dict[UUID, Escrow] = {}
        self._disputes: dict[UUID, Dispute] = {}
        self._events: list[EscrowEvent] = []
        self._event_seq = 0

    async def init(self) -> None:
        logger.info("Using in-memory mock DB (USE_MOCK_DB=true).")

    async def close(self) -> None:
        return None

    async def upsert_user(
        self,
        telegram_user_id: int,
        username: str | None = None,
        first_name: str | None = None,
        email: str | None = None,
    ) -> User:
        now = utc_now()
        existing = self._users.get(telegram_user_id)
        if existing:
            updated = existing.model_copy(
                update={
                    "username": username if username is not None else existing.username,
                    "first_name": first_name if first_name is not None else existing.first_name,
                    "email": email if email is not None else existing.email,
                    "updated_at": now,
                }
            )
            self._users[telegram_user_id] = updated
            return updated
        user = User(
            telegram_user_id=telegram_user_id,
            username=username,
            first_name=first_name,
            email=email,
            created_at=now,
            updated_at=now,
        )
        self._users[telegram_user_id] = user
        return user

    async def get_user(self, telegram_user_id: int) -> User | None:
        return self._users.get(telegram_user_id)

    async def find_user_by_username(self, username: str) -> User | None:
        target = username.lstrip("@").strip().lower()
        for user in self._users.values():
            if user.username and user.username.lower() == target:
                return user
        return None

    async def get_active_escrow(self, chat_id: int) -> Escrow | None:
        candidates = [
            e
            for e in self._escrows.values()
            if e.chat_id == chat_id and e.status not in TERMINAL_STATUSES
        ]
        if not candidates:
            return None
        return max(candidates, key=lambda e: e.updated_at)

    async def get_latest_escrow(self, chat_id: int) -> Escrow | None:
        candidates = [e for e in self._escrows.values() if e.chat_id == chat_id]
        if not candidates:
            return None
        return max(candidates, key=lambda e: e.updated_at)

    async def get_escrow_by_id(self, escrow_id: UUID) -> Escrow | None:
        return self._escrows.get(escrow_id)

    async def get_escrow_by_payment_reference(self, reference: str) -> Escrow | None:
        for e in self._escrows.values():
            if e.payment_reference == reference:
                return e
        return None

    async def create_or_update_escrow(
        self,
        *,
        chat_id: int,
        actor_id: int | None,
        item_description: str,
        amount_kobo: int,
        currency: str = "NGN",
        agreed_conditions: list[str],
        delivery_deadline: str | None = None,
        buyer_id: int | None = None,
        seller_id: int | None = None,
    ) -> tuple[Escrow, bool]:
        if amount_kobo <= 0:
            raise EscrowError("amount_kobo must be greater than zero.")
        now = utc_now()
        active = await self.get_active_escrow(chat_id)

        if active and active.status in {
            EscrowStatus.DRAFTING,
            EscrowStatus.AWAITING_AGREEMENT,
        }:
            assert_transition(active.status, EscrowStatus.AWAITING_AGREEMENT)
            # Updating terms always resets buyer/seller agreement flags for safety.
            updated = active.model_copy(
                update={
                    "status": EscrowStatus.AWAITING_AGREEMENT,
                    "item_description": item_description.strip(),
                    "amount_kobo": amount_kobo,
                    "currency": currency.upper(),
                    "agreed_conditions": [c.strip() for c in agreed_conditions if c.strip()],
                    "delivery_deadline": delivery_deadline,
                    "buyer_id": buyer_id if buyer_id is not None else active.buyer_id,
                    "seller_id": seller_id if seller_id is not None else active.seller_id,
                    "buyer_agreed": False,
                    "seller_agreed": False,
                    "updated_at": now,
                }
            )
            self._escrows[updated.id] = updated
            await self.log_event(
                updated.id,
                "ESCROW_TERMS_UPDATED",
                actor_id,
                {
                    "item_description": updated.item_description,
                    "amount_kobo": updated.amount_kobo,
                    "currency": updated.currency,
                },
            )
            return updated, False

        if active:
            raise EscrowError(
                f"Cannot overwrite an escrow in {active.status.value} state. Use /reset to start a new one."
            )

        escrow = Escrow(
            id=uuid4(),
            chat_id=chat_id,
            status=EscrowStatus.AWAITING_AGREEMENT,
            buyer_id=buyer_id,
            seller_id=seller_id,
            buyer_agreed=False,
            seller_agreed=False,
            item_description=item_description.strip(),
            amount_kobo=amount_kobo,
            currency=currency.upper(),
            agreed_conditions=[c.strip() for c in agreed_conditions if c.strip()],
            delivery_deadline=delivery_deadline,
            created_at=now,
            updated_at=now,
        )
        self._escrows[escrow.id] = escrow
        await self.log_event(
            escrow.id,
            "ESCROW_CREATED",
            actor_id,
            {
                "item_description": escrow.item_description,
                "amount_kobo": escrow.amount_kobo,
                "currency": escrow.currency,
            },
        )
        return escrow, True

    async def set_card_message_id(self, escrow_id: UUID, message_id: int) -> None:
        escrow = self._escrows.get(escrow_id)
        if not escrow:
            return
        self._escrows[escrow_id] = escrow.model_copy(
            update={"card_message_id": message_id, "updated_at": utc_now()}
        )

    async def record_party_agreement(
        self,
        *,
        escrow_id: UUID,
        actor_id: int,
        role: str,
    ) -> tuple[Escrow, bool]:
        if role not in {"buyer", "seller"}:
            raise EscrowError("Role must be 'buyer' or 'seller'.")
        escrow = self._escrows.get(escrow_id)
        if not escrow:
            raise EscrowError("Escrow not found.")
        if escrow.status not in {EscrowStatus.DRAFTING, EscrowStatus.AWAITING_AGREEMENT}:
            raise EscrowError(
                f"Cannot record agreement while escrow is {escrow.status.value}."
            )

        buyer_id = escrow.buyer_id
        seller_id = escrow.seller_id
        buyer_agreed = escrow.buyer_agreed
        seller_agreed = escrow.seller_agreed

        if role == "buyer":
            if seller_id is not None and seller_id == actor_id:
                raise EscrowError("The seller cannot also agree as the buyer.")
            if buyer_id is not None and buyer_id != actor_id:
                raise EscrowError("A different buyer is already assigned to this escrow.")
            buyer_id = actor_id
            buyer_agreed = True
        else:
            if buyer_id is not None and buyer_id == actor_id:
                raise EscrowError("The buyer cannot also agree as the seller.")
            if seller_id is not None and seller_id != actor_id:
                raise EscrowError("A different seller is already assigned to this escrow.")
            seller_id = actor_id
            seller_agreed = True

        both_agreed = buyer_agreed and seller_agreed
        new_status = (
            EscrowStatus.AWAITING_PAYMENT if both_agreed else EscrowStatus.AWAITING_AGREEMENT
        )
        assert_transition(escrow.status, new_status)

        updated = escrow.model_copy(
            update={
                "status": new_status,
                "buyer_id": buyer_id,
                "seller_id": seller_id,
                "buyer_agreed": buyer_agreed,
                "seller_agreed": seller_agreed,
                "updated_at": utc_now(),
            }
        )
        self._escrows[escrow_id] = updated
        await self.log_event(
            escrow_id,
            f"{role.upper()}_AGREED",
            actor_id,
            {"both_agreed": both_agreed, "status": new_status.value},
        )
        return updated, both_agreed

    async def save_payment_link(
        self,
        *,
        escrow_id: UUID,
        actor_id: int | None,
        reference: str,
        payment_url: str,
        mode: str,
    ) -> Escrow:
        escrow = self._escrows.get(escrow_id)
        if not escrow:
            raise EscrowError("Escrow not found.")
        if escrow.status != EscrowStatus.AWAITING_PAYMENT:
            raise EscrowError(
                "Both buyer and seller must agree before generating a payment link."
            )
        updated = escrow.model_copy(
            update={
                "payment_reference": reference,
                "payment_url": payment_url,
                "updated_at": utc_now(),
            }
        )
        self._escrows[escrow_id] = updated
        await self.log_event(
            escrow_id,
            "PAYMENT_LINK_GENERATED",
            actor_id,
            {"reference": reference, "mode": mode, "url": payment_url},
        )
        return updated

    async def mark_funded(
        self,
        *,
        escrow_id: UUID,
        actor_id: int | None,
        reference: str | None,
        source: str,
    ) -> Escrow:
        escrow = self._escrows.get(escrow_id)
        if not escrow:
            raise EscrowError("Escrow not found.")
        if escrow.status == EscrowStatus.FUNDED:
            return escrow
        assert_transition(escrow.status, EscrowStatus.FUNDED)
        updated = escrow.model_copy(
            update={
                "status": EscrowStatus.FUNDED,
                "payment_reference": reference or escrow.payment_reference,
                "updated_at": utc_now(),
            }
        )
        self._escrows[escrow_id] = updated
        await self.log_event(
            escrow_id,
            "ESCROW_FUNDED",
            actor_id,
            {"reference": updated.payment_reference, "source": source},
        )
        return updated

    async def mark_shipped(
        self,
        *,
        escrow_id: UUID,
        actor_id: int | None,
        tracking_note: str,
    ) -> Escrow:
        escrow = self._escrows.get(escrow_id)
        if not escrow:
            raise EscrowError("Escrow not found.")
        assert_transition(escrow.status, EscrowStatus.IN_DELIVERY)
        updated = escrow.model_copy(
            update={
                "status": EscrowStatus.IN_DELIVERY,
                "tracking_note": tracking_note.strip(),
                "updated_at": utc_now(),
            }
        )
        self._escrows[escrow_id] = updated
        await self.log_event(
            escrow_id,
            "MARKED_AS_SHIPPED",
            actor_id,
            {"tracking_note": updated.tracking_note},
        )
        return updated

    async def confirm_delivery_and_release(
        self,
        *,
        escrow_id: UUID,
        actor_id: int,
    ) -> Escrow:
        escrow = self._escrows.get(escrow_id)
        if not escrow:
            raise EscrowError("Escrow not found.")
        if escrow.buyer_id is not None and escrow.buyer_id != actor_id:
            raise EscrowError("Only the Buyer can confirm delivery and release funds.")
        if escrow.status not in {EscrowStatus.FUNDED, EscrowStatus.IN_DELIVERY}:
            raise EscrowError(
                f"Cannot release funds while escrow is {escrow.status.value}."
            )
        assert_transition(escrow.status, EscrowStatus.RELEASED)
        updated = escrow.model_copy(
            update={
                "status": EscrowStatus.RELEASED,
                "updated_at": utc_now(),
            }
        )
        self._escrows[escrow_id] = updated
        await self.log_event(
            escrow_id,
            "FUNDS_RELEASED",
            actor_id,
            {"amount_kobo": updated.amount_kobo, "currency": updated.currency},
        )
        return updated

    async def open_dispute(
        self,
        *,
        escrow_id: UUID,
        actor_id: int | None,
        reason: str,
        evidence_urls: list[str] | None = None,
    ) -> tuple[Escrow, Dispute]:
        escrow = self._escrows.get(escrow_id)
        if not escrow:
            raise EscrowError("Escrow not found.")
        assert_transition(escrow.status, EscrowStatus.DISPUTED)
        now = utc_now()
        updated_escrow = escrow.model_copy(
            update={"status": EscrowStatus.DISPUTED, "updated_at": now}
        )
        self._escrows[escrow_id] = updated_escrow

        existing = await self.get_latest_dispute(escrow_id)
        urls = list(evidence_urls or [])
        if existing and existing.resolved_at is None:
            merged_urls = list(dict.fromkeys([*existing.evidence_urls, *urls]))
            dispute = existing.model_copy(
                update={
                    "reason": reason.strip() or existing.reason,
                    "evidence_urls": merged_urls,
                    "updated_at": now,
                }
            )
        else:
            dispute = Dispute(
                id=uuid4(),
                escrow_id=escrow_id,
                opened_by=actor_id,
                reason=reason.strip() or "Dispute opened by participant.",
                evidence_urls=urls,
                created_at=now,
                updated_at=now,
            )
        self._disputes[dispute.id] = dispute
        await self.log_event(
            escrow_id,
            "DISPUTE_OPENED",
            actor_id,
            {"reason": dispute.reason, "evidence_count": len(dispute.evidence_urls)},
        )
        return updated_escrow, dispute

    async def get_latest_dispute(self, escrow_id: UUID) -> Dispute | None:
        matches = [d for d in self._disputes.values() if d.escrow_id == escrow_id]
        if not matches:
            return None
        return max(matches, key=lambda d: d.created_at)

    async def propose_dispute_resolution(
        self,
        *,
        escrow_id: UUID,
        actor_id: int | None,
        verdict: DisputeVerdict,
        refund_percent: int,
        reasoning: str,
        evidence_urls: list[str] | None = None,
    ) -> tuple[Escrow, Dispute]:
        escrow = self._escrows.get(escrow_id)
        if not escrow:
            raise EscrowError("Escrow not found.")
        if escrow.status not in {
            EscrowStatus.FUNDED,
            EscrowStatus.IN_DELIVERY,
            EscrowStatus.DISPUTED,
        }:
            raise EscrowError(
                f"Cannot propose dispute resolution while escrow is {escrow.status.value}."
            )
        if escrow.status != EscrowStatus.DISPUTED:
            escrow, dispute = await self.open_dispute(
                escrow_id=escrow_id,
                actor_id=actor_id,
                reason="Evidence photo submitted for mediation.",
                evidence_urls=evidence_urls,
            )
        else:
            dispute = await self.get_latest_dispute(escrow_id)
            if not dispute:
                escrow, dispute = await self.open_dispute(
                    escrow_id=escrow_id,
                    actor_id=actor_id,
                    reason="Evidence photo submitted for mediation.",
                    evidence_urls=evidence_urls,
                )

        clamped_percent = max(0, min(100, refund_percent))
        if verdict == DisputeVerdict.FULL_REFUND:
            clamped_percent = 100
        elif verdict == DisputeVerdict.RELEASE_TO_SELLER:
            clamped_percent = 0

        merged_urls = list(dict.fromkeys([*dispute.evidence_urls, *(evidence_urls or [])]))
        updated_dispute = dispute.model_copy(
            update={
                "ai_verdict": verdict,
                "refund_percent": clamped_percent,
                "ai_reasoning": reasoning.strip(),
                "evidence_urls": merged_urls,
                # Reset acceptances whenever a new verdict is proposed.
                "buyer_accepted": False,
                "seller_accepted": False,
                "escalated_to_human": False,
                "updated_at": utc_now(),
            }
        )
        self._disputes[updated_dispute.id] = updated_dispute
        await self.log_event(
            escrow_id,
            "DISPUTE_VERDICT_PROPOSED",
            actor_id,
            {
                "verdict": verdict.value,
                "refund_percent": clamped_percent,
                "reasoning": updated_dispute.ai_reasoning,
            },
        )
        return escrow, updated_dispute

    async def record_dispute_acceptance(
        self,
        *,
        escrow_id: UUID,
        actor_id: int,
    ) -> tuple[Escrow, Dispute, bool]:
        escrow = self._escrows.get(escrow_id)
        if not escrow:
            raise EscrowError("Escrow not found.")
        if escrow.status != EscrowStatus.DISPUTED:
            raise EscrowError(f"Escrow is not in DISPUTED state ({escrow.status.value}).")
        dispute = await self.get_latest_dispute(escrow_id)
        if not dispute or not dispute.ai_verdict:
            raise EscrowError("No AI verdict is available to accept yet.")

        if escrow.buyer_id == actor_id:
            buyer_accepted = True
            seller_accepted = dispute.seller_accepted
            role = "buyer"
        elif escrow.seller_id == actor_id:
            buyer_accepted = dispute.buyer_accepted
            seller_accepted = True
            role = "seller"
        else:
            raise EscrowError("Only the Buyer or Seller can accept this resolution.")

        both_accepted = buyer_accepted and seller_accepted
        now = utc_now()
        updated_dispute = dispute.model_copy(
            update={
                "buyer_accepted": buyer_accepted,
                "seller_accepted": seller_accepted,
                "resolved_at": now if both_accepted else None,
                "updated_at": now,
            }
        )
        self._disputes[updated_dispute.id] = updated_dispute

        await self.log_event(
            escrow_id,
            f"RESOLUTION_ACCEPTED_{role.upper()}",
            actor_id,
            {"both_accepted": both_accepted},
        )

        if both_accepted:
            target = (
                EscrowStatus.RELEASED
                if dispute.ai_verdict == DisputeVerdict.RELEASE_TO_SELLER
                else EscrowStatus.REFUNDED
            )
            assert_transition(escrow.status, target)
            escrow = escrow.model_copy(update={"status": target, "updated_at": now})
            self._escrows[escrow_id] = escrow
            await self.log_event(
                escrow_id,
                f"DISPUTE_RESOLVED_{target.value}",
                actor_id,
                {
                    "verdict": dispute.ai_verdict.value,
                    "refund_percent": dispute.refund_percent,
                },
            )

        return escrow, updated_dispute, both_accepted

    async def escalate_dispute(
        self,
        *,
        escrow_id: UUID,
        actor_id: int,
    ) -> tuple[Escrow, Dispute]:
        escrow = self._escrows.get(escrow_id)
        if not escrow:
            raise EscrowError("Escrow not found.")
        dispute = await self.get_latest_dispute(escrow_id)
        if not dispute:
            raise EscrowError("No active dispute found.")
        updated_dispute = dispute.model_copy(
            update={"escalated_to_human": True, "updated_at": utc_now()}
        )
        self._disputes[updated_dispute.id] = updated_dispute
        await self.log_event(
            escrow_id,
            "DISPUTE_ESCALATED_TO_HUMAN",
            actor_id,
            {"dispute_id": str(dispute.id)},
        )
        return escrow, updated_dispute

    async def reset_chat_escrow(self, chat_id: int) -> bool:
        to_delete = [eid for eid, e in self._escrows.items() if e.chat_id == chat_id]
        for eid in to_delete:
            self._escrows.pop(eid, None)
            dispute_ids = [did for did, d in self._disputes.items() if d.escrow_id == eid]
            for did in dispute_ids:
                self._disputes.pop(did, None)
            self._events = [ev for ev in self._events if ev.escrow_id != eid]
        self.clear_chat_history(chat_id)
        return bool(to_delete)

    async def log_event(
        self,
        escrow_id: UUID,
        event_type: str,
        actor_id: int | None = None,
        payload: dict[str, Any] | None = None,
    ) -> EscrowEvent:
        self._event_seq += 1
        event = EscrowEvent(
            id=self._event_seq,
            escrow_id=escrow_id,
            event_type=event_type,
            actor_id=actor_id,
            payload=dict(payload or {}),
            created_at=utc_now(),
        )
        self._events.append(event)
        return event

    async def list_recent_events(
        self, escrow_id: UUID, limit: int = 5
    ) -> list[EscrowEvent]:
        matches = [ev for ev in self._events if ev.escrow_id == escrow_id]
        matches.sort(key=lambda ev: (ev.created_at, ev.id), reverse=True)
        return matches[:limit]


class PostgresEscrowStore(_ChatHistoryMixin):
    """PostgreSQL adapter backed by asyncpg (compatible with Supabase)."""

    def __init__(self, dsn: str) -> None:
        super().__init__()
        self._dsn = dsn
        self._pool: asyncpg.Pool | None = None

    def _require_pool(self) -> asyncpg.Pool:
        if self._pool is None:
            raise RuntimeError("PostgresEscrowStore not initialized. Call init() first.")
        return self._pool

    async def init(self) -> None:
        self._pool = await asyncpg.create_pool(self._dsn, min_size=1, max_size=5)
        schema_sql = SCHEMA_PATH.read_text(encoding="utf-8")
        async with self._pool.acquire() as conn:
            await conn.execute(schema_sql)
        logger.info("Connected to PostgreSQL and ensured TrustBot schema.")

    async def close(self) -> None:
        if self._pool is not None:
            await self._pool.close()
            self._pool = None

    @staticmethod
    def _row_to_user(row: asyncpg.Record) -> User:
        return User(
            telegram_user_id=int(row["telegram_user_id"]),
            username=row["username"],
            first_name=row["first_name"],
            email=row["email"],
            created_at=row["created_at"],
            updated_at=row["updated_at"],
        )

    @staticmethod
    def _row_to_escrow(row: asyncpg.Record) -> Escrow:
        conditions = row["agreed_conditions"]
        if isinstance(conditions, str):
            conditions = json.loads(conditions)
        return Escrow(
            id=row["id"],
            chat_id=int(row["chat_id"]),
            status=EscrowStatus(row["status"]),
            buyer_id=int(row["buyer_id"]) if row["buyer_id"] is not None else None,
            seller_id=int(row["seller_id"]) if row["seller_id"] is not None else None,
            buyer_agreed=bool(row["buyer_agreed"]),
            seller_agreed=bool(row["seller_agreed"]),
            item_description=row["item_description"],
            amount_kobo=int(row["amount_kobo"]),
            currency=row["currency"],
            agreed_conditions=list(conditions or []),
            delivery_deadline=row["delivery_deadline"],
            tracking_note=row["tracking_note"],
            payment_reference=row["payment_reference"],
            payment_url=row["payment_url"],
            card_message_id=int(row["card_message_id"]) if row["card_message_id"] is not None else None,
            created_at=row["created_at"],
            updated_at=row["updated_at"],
        )

    @staticmethod
    def _row_to_dispute(row: asyncpg.Record) -> Dispute:
        urls = row["evidence_urls"]
        if isinstance(urls, str):
            urls = json.loads(urls)
        return Dispute(
            id=row["id"],
            escrow_id=row["escrow_id"],
            opened_by=int(row["opened_by"]) if row["opened_by"] is not None else None,
            reason=row["reason"],
            evidence_urls=list(urls or []),
            ai_verdict=DisputeVerdict(row["ai_verdict"]) if row["ai_verdict"] else None,
            refund_percent=int(row["refund_percent"]) if row["refund_percent"] is not None else None,
            ai_reasoning=row["ai_reasoning"],
            buyer_accepted=bool(row["buyer_accepted"]),
            seller_accepted=bool(row["seller_accepted"]),
            escalated_to_human=bool(row["escalated_to_human"]),
            resolved_at=row["resolved_at"],
            created_at=row["created_at"],
            updated_at=row["updated_at"],
        )

    @staticmethod
    def _row_to_event(row: asyncpg.Record) -> EscrowEvent:
        payload = row["payload"]
        if isinstance(payload, str):
            payload = json.loads(payload)
        return EscrowEvent(
            id=int(row["id"]),
            escrow_id=row["escrow_id"],
            event_type=row["event_type"],
            actor_id=int(row["actor_id"]) if row["actor_id"] is not None else None,
            payload=dict(payload or {}),
            created_at=row["created_at"],
        )

    async def upsert_user(
        self,
        telegram_user_id: int,
        username: str | None = None,
        first_name: str | None = None,
        email: str | None = None,
    ) -> User:
        pool = self._require_pool()
        row = await pool.fetchrow(
            """
            INSERT INTO users (telegram_user_id, username, first_name, email, updated_at)
            VALUES ($1, $2, $3, $4, NOW())
            ON CONFLICT (telegram_user_id) DO UPDATE SET
              username = COALESCE(EXCLUDED.username, users.username),
              first_name = COALESCE(EXCLUDED.first_name, users.first_name),
              email = COALESCE(EXCLUDED.email, users.email),
              updated_at = NOW()
            RETURNING *
            """,
            telegram_user_id,
            username,
            first_name,
            email,
        )
        return self._row_to_user(row)

    async def get_user(self, telegram_user_id: int) -> User | None:
        pool = self._require_pool()
        row = await pool.fetchrow(
            "SELECT * FROM users WHERE telegram_user_id = $1", telegram_user_id
        )
        return self._row_to_user(row) if row else None

    async def find_user_by_username(self, username: str) -> User | None:
        pool = self._require_pool()
        clean = username.lstrip("@").strip().lower()
        row = await pool.fetchrow(
            "SELECT * FROM users WHERE LOWER(username) = $1 LIMIT 1", clean
        )
        return self._row_to_user(row) if row else None

    async def get_active_escrow(self, chat_id: int) -> Escrow | None:
        pool = self._require_pool()
        row = await pool.fetchrow(
            """
            SELECT * FROM escrows
            WHERE chat_id = $1 AND status NOT IN ('RELEASED', 'REFUNDED')
            ORDER BY updated_at DESC
            LIMIT 1
            """,
            chat_id,
        )
        return self._row_to_escrow(row) if row else None

    async def get_latest_escrow(self, chat_id: int) -> Escrow | None:
        pool = self._require_pool()
        row = await pool.fetchrow(
            "SELECT * FROM escrows WHERE chat_id = $1 ORDER BY updated_at DESC LIMIT 1",
            chat_id,
        )
        return self._row_to_escrow(row) if row else None

    async def get_escrow_by_id(self, escrow_id: UUID) -> Escrow | None:
        pool = self._require_pool()
        row = await pool.fetchrow("SELECT * FROM escrows WHERE id = $1", escrow_id)
        return self._row_to_escrow(row) if row else None

    async def get_escrow_by_payment_reference(self, reference: str) -> Escrow | None:
        pool = self._require_pool()
        row = await pool.fetchrow(
            "SELECT * FROM escrows WHERE payment_reference = $1 LIMIT 1", reference
        )
        return self._row_to_escrow(row) if row else None

    async def create_or_update_escrow(
        self,
        *,
        chat_id: int,
        actor_id: int | None,
        item_description: str,
        amount_kobo: int,
        currency: str = "NGN",
        agreed_conditions: list[str],
        delivery_deadline: str | None = None,
        buyer_id: int | None = None,
        seller_id: int | None = None,
    ) -> tuple[Escrow, bool]:
        if amount_kobo <= 0:
            raise EscrowError("amount_kobo must be greater than zero.")
        pool = self._require_pool()
        clean_conditions = [c.strip() for c in agreed_conditions if c.strip()]
        active = await self.get_active_escrow(chat_id)

        if active and active.status in {EscrowStatus.DRAFTING, EscrowStatus.AWAITING_AGREEMENT}:
            assert_transition(active.status, EscrowStatus.AWAITING_AGREEMENT)
            row = await pool.fetchrow(
                """
                UPDATE escrows SET
                  status = 'AWAITING_AGREEMENT',
                  item_description = $2,
                  amount_kobo = $3,
                  currency = $4,
                  agreed_conditions = $5::jsonb,
                  delivery_deadline = $6,
                  buyer_id = COALESCE($7, buyer_id),
                  seller_id = COALESCE($8, seller_id),
                  buyer_agreed = FALSE,
                  seller_agreed = FALSE,
                  updated_at = NOW()
                WHERE id = $1
                RETURNING *
                """,
                active.id,
                item_description.strip(),
                amount_kobo,
                currency.upper(),
                json.dumps(clean_conditions),
                delivery_deadline,
                buyer_id,
                seller_id,
            )
            escrow = self._row_to_escrow(row)
            await self.log_event(
                escrow.id,
                "ESCROW_TERMS_UPDATED",
                actor_id,
                {"item_description": escrow.item_description, "amount_kobo": escrow.amount_kobo},
            )
            return escrow, False

        if active:
            raise EscrowError(
                f"Cannot overwrite an escrow in {active.status.value} state. Use /reset to start a new one."
            )

        row = await pool.fetchrow(
            """
            INSERT INTO escrows (
              chat_id, status, buyer_id, seller_id, buyer_agreed, seller_agreed,
              item_description, amount_kobo, currency, agreed_conditions, delivery_deadline
            )
            VALUES ($1, 'AWAITING_AGREEMENT', $2, $3, FALSE, FALSE, $4, $5, $6, $7::jsonb, $8)
            RETURNING *
            """,
            chat_id,
            buyer_id,
            seller_id,
            item_description.strip(),
            amount_kobo,
            currency.upper(),
            json.dumps(clean_conditions),
            delivery_deadline,
        )
        escrow = self._row_to_escrow(row)
        await self.log_event(
            escrow.id,
            "ESCROW_CREATED",
            actor_id,
            {"item_description": escrow.item_description, "amount_kobo": escrow.amount_kobo},
        )
        return escrow, True

    async def set_card_message_id(self, escrow_id: UUID, message_id: int) -> None:
        pool = self._require_pool()
        await pool.execute(
            "UPDATE escrows SET card_message_id = $2, updated_at = NOW() WHERE id = $1",
            escrow_id,
            message_id,
        )

    async def record_party_agreement(
        self, *, escrow_id: UUID, actor_id: int, role: str
    ) -> tuple[Escrow, bool]:
        if role not in {"buyer", "seller"}:
            raise EscrowError("Role must be 'buyer' or 'seller'.")
        pool = self._require_pool()
        escrow = await self.get_escrow_by_id(escrow_id)
        if not escrow:
            raise EscrowError("Escrow not found.")
        if escrow.status not in {EscrowStatus.DRAFTING, EscrowStatus.AWAITING_AGREEMENT}:
            raise EscrowError(f"Cannot record agreement while escrow is {escrow.status.value}.")

        buyer_id, seller_id = escrow.buyer_id, escrow.seller_id
        buyer_agreed, seller_agreed = escrow.buyer_agreed, escrow.seller_agreed

        if role == "buyer":
            if seller_id == actor_id:
                raise EscrowError("The seller cannot also agree as the buyer.")
            if buyer_id is not None and buyer_id != actor_id:
                raise EscrowError("A different buyer is already assigned to this escrow.")
            buyer_id, buyer_agreed = actor_id, True
        else:
            if buyer_id == actor_id:
                raise EscrowError("The buyer cannot also agree as the seller.")
            if seller_id is not None and seller_id != actor_id:
                raise EscrowError("A different seller is already assigned to this escrow.")
            seller_id, seller_agreed = actor_id, True

        both_agreed = buyer_agreed and seller_agreed
        new_status = (
            EscrowStatus.AWAITING_PAYMENT if both_agreed else EscrowStatus.AWAITING_AGREEMENT
        )
        assert_transition(escrow.status, new_status)

        row = await pool.fetchrow(
            """
            UPDATE escrows SET
              status = $2, buyer_id = $3, seller_id = $4,
              buyer_agreed = $5, seller_agreed = $6, updated_at = NOW()
            WHERE id = $1
            RETURNING *
            """,
            escrow_id,
            new_status.value,
            buyer_id,
            seller_id,
            buyer_agreed,
            seller_agreed,
        )
        updated = self._row_to_escrow(row)
        await self.log_event(
            escrow_id,
            f"{role.upper()}_AGREED",
            actor_id,
            {"both_agreed": both_agreed, "status": new_status.value},
        )
        return updated, both_agreed

    async def save_payment_link(
        self, *, escrow_id: UUID, actor_id: int | None, reference: str, payment_url: str, mode: str
    ) -> Escrow:
        pool = self._require_pool()
        escrow = await self.get_escrow_by_id(escrow_id)
        if not escrow:
            raise EscrowError("Escrow not found.")
        if escrow.status != EscrowStatus.AWAITING_PAYMENT:
            raise EscrowError("Both buyer and seller must agree before generating a payment link.")
        row = await pool.fetchrow(
            """
            UPDATE escrows SET payment_reference = $2, payment_url = $3, updated_at = NOW()
            WHERE id = $1 RETURNING *
            """,
            escrow_id,
            reference,
            payment_url,
        )
        updated = self._row_to_escrow(row)
        await self.log_event(
            escrow_id,
            "PAYMENT_LINK_GENERATED",
            actor_id,
            {"reference": reference, "mode": mode, "url": payment_url},
        )
        return updated

    async def mark_funded(
        self, *, escrow_id: UUID, actor_id: int | None, reference: str | None, source: str
    ) -> Escrow:
        pool = self._require_pool()
        escrow = await self.get_escrow_by_id(escrow_id)
        if not escrow:
            raise EscrowError("Escrow not found.")
        if escrow.status == EscrowStatus.FUNDED:
            return escrow
        assert_transition(escrow.status, EscrowStatus.FUNDED)
        row = await pool.fetchrow(
            """
            UPDATE escrows SET
              status = 'FUNDED',
              payment_reference = COALESCE($2, payment_reference),
              updated_at = NOW()
            WHERE id = $1 RETURNING *
            """,
            escrow_id,
            reference,
        )
        updated = self._row_to_escrow(row)
        await self.log_event(
            escrow_id,
            "ESCROW_FUNDED",
            actor_id,
            {"reference": updated.payment_reference, "source": source},
        )
        return updated

    async def mark_shipped(
        self, *, escrow_id: UUID, actor_id: int | None, tracking_note: str
    ) -> Escrow:
        pool = self._require_pool()
        escrow = await self.get_escrow_by_id(escrow_id)
        if not escrow:
            raise EscrowError("Escrow not found.")
        assert_transition(escrow.status, EscrowStatus.IN_DELIVERY)
        row = await pool.fetchrow(
            """
            UPDATE escrows SET status = 'IN_DELIVERY', tracking_note = $2, updated_at = NOW()
            WHERE id = $1 RETURNING *
            """,
            escrow_id,
            tracking_note.strip(),
        )
        updated = self._row_to_escrow(row)
        await self.log_event(
            escrow_id,
            "MARKED_AS_SHIPPED",
            actor_id,
            {"tracking_note": updated.tracking_note},
        )
        return updated

    async def confirm_delivery_and_release(self, *, escrow_id: UUID, actor_id: int) -> Escrow:
        pool = self._require_pool()
        escrow = await self.get_escrow_by_id(escrow_id)
        if not escrow:
            raise EscrowError("Escrow not found.")
        if escrow.buyer_id is not None and escrow.buyer_id != actor_id:
            raise EscrowError("Only the Buyer can confirm delivery and release funds.")
        if escrow.status not in {EscrowStatus.FUNDED, EscrowStatus.IN_DELIVERY}:
            raise EscrowError(f"Cannot release funds while escrow is {escrow.status.value}.")
        assert_transition(escrow.status, EscrowStatus.RELEASED)
        row = await pool.fetchrow(
            "UPDATE escrows SET status = 'RELEASED', updated_at = NOW() WHERE id = $1 RETURNING *",
            escrow_id,
        )
        updated = self._row_to_escrow(row)
        await self.log_event(
            escrow_id,
            "FUNDS_RELEASED",
            actor_id,
            {"amount_kobo": updated.amount_kobo, "currency": updated.currency},
        )
        return updated

    async def open_dispute(
        self,
        *,
        escrow_id: UUID,
        actor_id: int | None,
        reason: str,
        evidence_urls: list[str] | None = None,
    ) -> tuple[Escrow, Dispute]:
        pool = self._require_pool()
        escrow = await self.get_escrow_by_id(escrow_id)
        if not escrow:
            raise EscrowError("Escrow not found.")
        assert_transition(escrow.status, EscrowStatus.DISPUTED)
        row = await pool.fetchrow(
            "UPDATE escrows SET status = 'DISPUTED', updated_at = NOW() WHERE id = $1 RETURNING *",
            escrow_id,
        )
        updated_escrow = self._row_to_escrow(row)
        existing = await self.get_latest_dispute(escrow_id)
        urls = list(evidence_urls or [])
        if existing and existing.resolved_at is None:
            merged_urls = list(dict.fromkeys([*existing.evidence_urls, *urls]))
            drow = await pool.fetchrow(
                """
                UPDATE disputes SET reason = $2, evidence_urls = $3::jsonb, updated_at = NOW()
                WHERE id = $1 RETURNING *
                """,
                existing.id,
                reason.strip() or existing.reason,
                json.dumps(merged_urls),
            )
        else:
            drow = await pool.fetchrow(
                """
                INSERT INTO disputes (escrow_id, opened_by, reason, evidence_urls)
                VALUES ($1, $2, $3, $4::jsonb)
                RETURNING *
                """,
                escrow_id,
                actor_id,
                reason.strip() or "Dispute opened by participant.",
                json.dumps(urls),
            )
        dispute = self._row_to_dispute(drow)
        await self.log_event(
            escrow_id,
            "DISPUTE_OPENED",
            actor_id,
            {"reason": dispute.reason, "evidence_count": len(dispute.evidence_urls)},
        )
        return updated_escrow, dispute

    async def get_latest_dispute(self, escrow_id: UUID) -> Dispute | None:
        pool = self._require_pool()
        row = await pool.fetchrow(
            "SELECT * FROM disputes WHERE escrow_id = $1 ORDER BY created_at DESC LIMIT 1",
            escrow_id,
        )
        return self._row_to_dispute(row) if row else None

    async def propose_dispute_resolution(
        self,
        *,
        escrow_id: UUID,
        actor_id: int | None,
        verdict: DisputeVerdict,
        refund_percent: int,
        reasoning: str,
        evidence_urls: list[str] | None = None,
    ) -> tuple[Escrow, Dispute]:
        pool = self._require_pool()
        escrow = await self.get_escrow_by_id(escrow_id)
        if not escrow:
            raise EscrowError("Escrow not found.")
        if escrow.status not in {
            EscrowStatus.FUNDED,
            EscrowStatus.IN_DELIVERY,
            EscrowStatus.DISPUTED,
        }:
            raise EscrowError(
                f"Cannot propose dispute resolution while escrow is {escrow.status.value}."
            )
        if escrow.status != EscrowStatus.DISPUTED:
            escrow, dispute = await self.open_dispute(
                escrow_id=escrow_id,
                actor_id=actor_id,
                reason="Evidence photo submitted for mediation.",
                evidence_urls=evidence_urls,
            )
        else:
            dispute = await self.get_latest_dispute(escrow_id)
            if not dispute:
                escrow, dispute = await self.open_dispute(
                    escrow_id=escrow_id,
                    actor_id=actor_id,
                    reason="Evidence photo submitted for mediation.",
                    evidence_urls=evidence_urls,
                )

        clamped_percent = max(0, min(100, refund_percent))
        if verdict == DisputeVerdict.FULL_REFUND:
            clamped_percent = 100
        elif verdict == DisputeVerdict.RELEASE_TO_SELLER:
            clamped_percent = 0

        merged_urls = list(dict.fromkeys([*dispute.evidence_urls, *(evidence_urls or [])]))
        drow = await pool.fetchrow(
            """
            UPDATE disputes SET
              ai_verdict = $2,
              refund_percent = $3,
              ai_reasoning = $4,
              evidence_urls = $5::jsonb,
              buyer_accepted = FALSE,
              seller_accepted = FALSE,
              escalated_to_human = FALSE,
              updated_at = NOW()
            WHERE id = $1
            RETURNING *
            """,
            dispute.id,
            verdict.value,
            clamped_percent,
            reasoning.strip(),
            json.dumps(merged_urls),
        )
        updated_dispute = self._row_to_dispute(drow)
        await self.log_event(
            escrow_id,
            "DISPUTE_VERDICT_PROPOSED",
            actor_id,
            {
                "verdict": verdict.value,
                "refund_percent": clamped_percent,
                "reasoning": updated_dispute.ai_reasoning,
            },
        )
        return escrow, updated_dispute

    async def record_dispute_acceptance(
        self, *, escrow_id: UUID, actor_id: int
    ) -> tuple[Escrow, Dispute, bool]:
        pool = self._require_pool()
        escrow = await self.get_escrow_by_id(escrow_id)
        if not escrow:
            raise EscrowError("Escrow not found.")
        if escrow.status != EscrowStatus.DISPUTED:
            raise EscrowError(f"Escrow is not in DISPUTED state ({escrow.status.value}).")
        dispute = await self.get_latest_dispute(escrow_id)
        if not dispute or not dispute.ai_verdict:
            raise EscrowError("No AI verdict is available to accept yet.")

        if escrow.buyer_id == actor_id:
            buyer_accepted, seller_accepted, role = True, dispute.seller_accepted, "buyer"
        elif escrow.seller_id == actor_id:
            buyer_accepted, seller_accepted, role = dispute.buyer_accepted, True, "seller"
        else:
            raise EscrowError("Only the Buyer or Seller can accept this resolution.")

        both_accepted = buyer_accepted and seller_accepted
        drow = await pool.fetchrow(
            """
            UPDATE disputes SET
              buyer_accepted = $2,
              seller_accepted = $3,
              resolved_at = CASE WHEN $4 THEN NOW() ELSE NULL END,
              updated_at = NOW()
            WHERE id = $1 RETURNING *
            """,
            dispute.id,
            buyer_accepted,
            seller_accepted,
            both_accepted,
        )
        updated_dispute = self._row_to_dispute(drow)
        await self.log_event(
            escrow_id,
            f"RESOLUTION_ACCEPTED_{role.upper()}",
            actor_id,
            {"both_accepted": both_accepted},
        )

        if both_accepted:
            target = (
                EscrowStatus.RELEASED
                if dispute.ai_verdict == DisputeVerdict.RELEASE_TO_SELLER
                else EscrowStatus.REFUNDED
            )
            assert_transition(escrow.status, target)
            erow = await pool.fetchrow(
                "UPDATE escrows SET status = $2, updated_at = NOW() WHERE id = $1 RETURNING *",
                escrow_id,
                target.value,
            )
            escrow = self._row_to_escrow(erow)
            await self.log_event(
                escrow_id,
                f"DISPUTE_RESOLVED_{target.value}",
                actor_id,
                {
                    "verdict": dispute.ai_verdict.value,
                    "refund_percent": dispute.refund_percent,
                },
            )
        return escrow, updated_dispute, both_accepted

    async def escalate_dispute(self, *, escrow_id: UUID, actor_id: int) -> tuple[Escrow, Dispute]:
        pool = self._require_pool()
        escrow = await self.get_escrow_by_id(escrow_id)
        if not escrow:
            raise EscrowError("Escrow not found.")
        dispute = await self.get_latest_dispute(escrow_id)
        if not dispute:
            raise EscrowError("No active dispute found.")
        drow = await pool.fetchrow(
            "UPDATE disputes SET escalated_to_human = TRUE, updated_at = NOW() WHERE id = $1 RETURNING *",
            dispute.id,
        )
        updated_dispute = self._row_to_dispute(drow)
        await self.log_event(
            escrow_id,
            "DISPUTE_ESCALATED_TO_HUMAN",
            actor_id,
            {"dispute_id": str(dispute.id)},
        )
        return escrow, updated_dispute

    async def reset_chat_escrow(self, chat_id: int) -> bool:
        pool = self._require_pool()
        result = await pool.execute("DELETE FROM escrows WHERE chat_id = $1", chat_id)
        self.clear_chat_history(chat_id)
        return not result.endswith(" 0")

    async def log_event(
        self,
        escrow_id: UUID,
        event_type: str,
        actor_id: int | None = None,
        payload: dict[str, Any] | None = None,
    ) -> EscrowEvent:
        pool = self._require_pool()
        row = await pool.fetchrow(
            """
            INSERT INTO escrow_events (escrow_id, event_type, actor_id, payload)
            VALUES ($1, $2, $3, $4::jsonb)
            RETURNING *
            """,
            escrow_id,
            event_type,
            actor_id,
            json.dumps(payload or {}),
        )
        return self._row_to_event(row)

    async def list_recent_events(
        self, escrow_id: UUID, limit: int = 5
    ) -> list[EscrowEvent]:
        pool = self._require_pool()
        rows = await pool.fetch(
            """
            SELECT * FROM escrow_events
            WHERE escrow_id = $1
            ORDER BY created_at DESC, id DESC
            LIMIT $2
            """,
            escrow_id,
            limit,
        )
        return [self._row_to_event(r) for r in rows]


def create_store(settings: Settings) -> EscrowStore:
    if settings.use_mock_db:
        return InMemoryEscrowStore()
    return PostgresEscrowStore(settings.database_url)
