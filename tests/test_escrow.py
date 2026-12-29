"""Verification tests for TrustBot Python MVP (state machine, disputes, Paystack, FastAPI)."""

from __future__ import annotations

import json

import httpx
import pytest

from trustbot.bot.cards import build_escrow_card, build_verdict_card
from trustbot.config import Settings
from trustbot.db.store import InMemoryEscrowStore
from trustbot.main import create_app
from trustbot.models import DisputeVerdict, EscrowError, EscrowStatus
from trustbot.payments.paystack import (
    compute_paystack_signature,
    create_payment_link,
    verify_paystack_signature,
)


def _settings(**overrides) -> Settings:
    defaults = {
        "telegram_bot_token": "",
        "polling": True,
        "google_api_key": "",
        "use_mock_db": True,
        "public_base_url": "http://localhost:8000",
        "paystack_secret_key": "",
    }
    defaults.update(overrides)
    return Settings(**defaults)


@pytest.mark.asyncio
async def test_happy_path_dual_agreement_and_buyer_only_release() -> None:
    store = InMemoryEscrowStore()
    await store.init()
    chat_id = -100123456
    buyer_id, seller_id = 101, 202

    escrow, created = await store.create_or_update_escrow(
        chat_id=chat_id,
        actor_id=buyer_id,
        item_description="iPhone 13 Pro 256GB",
        amount_kobo=45_000_000,
        currency="NGN",
        agreed_conditions=["Unlocked", "Battery health >= 85%", "No screen cracks"],
        delivery_deadline="2026-12-30",
    )
    assert created is True
    assert escrow.status == EscrowStatus.AWAITING_AGREEMENT

    # Only buyer agreed -> still AWAITING_AGREEMENT
    escrow, both = await store.record_party_agreement(
        escrow_id=escrow.id, actor_id=buyer_id, role="buyer"
    )
    assert both is False
    assert escrow.status == EscrowStatus.AWAITING_AGREEMENT

    # Same user cannot also agree as seller
    with pytest.raises(EscrowError):
        await store.record_party_agreement(
            escrow_id=escrow.id, actor_id=buyer_id, role="seller"
        )

    # Seller agrees -> AWAITING_PAYMENT
    escrow, both = await store.record_party_agreement(
        escrow_id=escrow.id, actor_id=seller_id, role="seller"
    )
    assert both is True
    assert escrow.status == EscrowStatus.AWAITING_PAYMENT

    # Generate mock fallback payment link
    link = await create_payment_link(escrow=escrow, settings=_settings())
    assert link.mode == "mock"
    assert link.url.endswith(f"/pay/{escrow.id}")

    escrow = await store.save_payment_link(
        escrow_id=escrow.id,
        actor_id=buyer_id,
        reference=link.reference,
        payment_url=link.url,
        mode=link.mode,
    )
    escrow = await store.mark_funded(
        escrow_id=escrow.id, actor_id=None, reference=link.reference, source="test"
    )
    assert escrow.status == EscrowStatus.FUNDED

    escrow = await store.mark_shipped(
        escrow_id=escrow.id, actor_id=seller_id, tracking_note="GIG Logistics #GIG-991"
    )
    assert escrow.status == EscrowStatus.IN_DELIVERY

    # Seller cannot release funds
    with pytest.raises(EscrowError):
        await store.confirm_delivery_and_release(escrow_id=escrow.id, actor_id=seller_id)

    # Buyer releases funds
    escrow = await store.confirm_delivery_and_release(
        escrow_id=escrow.id, actor_id=buyer_id
    )
    assert escrow.status == EscrowStatus.RELEASED

    events = await store.list_recent_events(escrow.id, limit=5)
    assert len(events) == 5
    assert events[0].event_type == "FUNDS_RELEASED"


@pytest.mark.asyncio
async def test_updating_draft_terms_resets_agreements() -> None:
    store = InMemoryEscrowStore()
    await store.init()
    chat_id = -100222
    escrow, _ = await store.create_or_update_escrow(
        chat_id=chat_id,
        actor_id=1,
        item_description="MacBook Air M2",
        amount_kobo=80_000_000,
        agreed_conditions=["Original charger"],
    )
    escrow, _ = await store.record_party_agreement(
        escrow_id=escrow.id, actor_id=1, role="buyer"
    )
    assert escrow.buyer_agreed is True

    updated, created = await store.create_or_update_escrow(
        chat_id=chat_id,
        actor_id=2,
        item_description="MacBook Air M2 (16GB)",
        amount_kobo=85_000_000,
        agreed_conditions=["Original charger", "AppleCare active"],
    )
    assert created is False
    assert updated.id == escrow.id
    assert updated.buyer_agreed is False
    assert updated.seller_agreed is False


@pytest.mark.asyncio
async def test_dispute_verdict_mutual_acceptance_and_card_rendering() -> None:
    store = InMemoryEscrowStore()
    await store.init()
    chat_id = -100333
    buyer_id, seller_id = 10, 20

    escrow, _ = await store.create_or_update_escrow(
        chat_id=chat_id,
        actor_id=buyer_id,
        item_description="PS5 Disc Edition",
        amount_kobo=60_000_000,
        agreed_conditions=["No scratches", "Two controllers included"],
    )
    await store.record_party_agreement(escrow_id=escrow.id, actor_id=buyer_id, role="buyer")
    await store.record_party_agreement(escrow_id=escrow.id, actor_id=seller_id, role="seller")
    await store.mark_funded(escrow_id=escrow.id, actor_id=None, reference="REF-1", source="demo_pay")

    escrow, dispute = await store.propose_dispute_resolution(
        escrow_id=escrow.id,
        actor_id=buyer_id,
        verdict=DisputeVerdict.PARTIAL_REFUND,
        refund_percent=30,
        reasoning="Photo shows only one controller instead of two as agreed.",
        evidence_urls=["telegram://photo-123"],
    )
    assert escrow.status == EscrowStatus.DISPUTED
    assert dispute.refund_percent == 30

    verdict_html, verdict_markup = build_verdict_card(escrow, dispute)
    assert "30%" in verdict_html
    assert verdict_markup is not None

    # First acceptance keeps DISPUTED
    escrow, dispute, both = await store.record_dispute_acceptance(
        escrow_id=escrow.id, actor_id=buyer_id
    )
    assert both is False
    assert escrow.status == EscrowStatus.DISPUTED

    # Second acceptance finalizes REFUNDED
    escrow, dispute, both = await store.record_dispute_acceptance(
        escrow_id=escrow.id, actor_id=seller_id
    )
    assert both is True
    assert escrow.status == EscrowStatus.REFUNDED

    card_html, _ = build_escrow_card(escrow, dispute=dispute)
    assert "REFUNDED" in card_html


def test_paystack_signature_verification() -> None:
    secret = "sk_test_supersecret"
    body = b'{"event":"charge.success","data":{"reference":"TB-123"}}'
    sig = compute_paystack_signature(body, secret)
    assert verify_paystack_signature(body, sig, secret) is True
    assert verify_paystack_signature(body, "deadbeef", secret) is False
    assert verify_paystack_signature(body, None, secret) is False
    assert verify_paystack_signature(body, sig, "") is False


@pytest.mark.asyncio
async def test_fastapi_mock_checkout_and_paystack_webhook() -> None:
    secret = "sk_test_webhook_secret"
    settings = _settings(paystack_secret_key=secret)
    store = InMemoryEscrowStore()
    await store.init()

    escrow, _ = await store.create_or_update_escrow(
        chat_id=-100444,
        actor_id=1,
        item_description="Sony WH-1000XM5",
        amount_kobo=35_000_000,
        agreed_conditions=["Sealed box"],
    )
    await store.record_party_agreement(escrow_id=escrow.id, actor_id=1, role="buyer")
    await store.record_party_agreement(escrow_id=escrow.id, actor_id=2, role="seller")
    await store.save_payment_link(
        escrow_id=escrow.id,
        actor_id=1,
        reference="TB-TEST-001",
        payment_url=f"http://localhost:8000/pay/{escrow.id}",
        mode="mock",
    )

    app = create_app(settings=settings, store=store, enable_bot=False)
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        health = await client.get("/health")
        assert health.status_code == 200
        assert health.json()["status"] == "ok"

        checkout = await client.get(f"/pay/{escrow.id}")
        assert checkout.status_code == 200
        assert "Sony WH-1000XM5" in checkout.text

        # Invalid signature rejected
        payload = json.dumps(
            {"event": "charge.success", "data": {"reference": "TB-TEST-001"}}
        ).encode("utf-8")
        bad = await client.post(
            "/webhooks/paystack",
            content=payload,
            headers={"x-paystack-signature": "invalid", "content-type": "application/json"},
        )
        assert bad.status_code == 401

        # Valid signature funds the escrow
        good_sig = compute_paystack_signature(payload, secret)
        ok = await client.post(
            "/webhooks/paystack",
            content=payload,
            headers={"x-paystack-signature": good_sig, "content-type": "application/json"},
        )
        assert ok.status_code == 200
        assert ok.json()["status"] == "FUNDED"
