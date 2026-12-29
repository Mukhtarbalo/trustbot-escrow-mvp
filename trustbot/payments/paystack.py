"""Paystack Test Mode payment link generator and HMAC-SHA512 webhook verifier."""

from __future__ import annotations

import hashlib
import hmac
import logging
import secrets
from dataclasses import dataclass

import httpx

from trustbot.config import Settings
from trustbot.models import Escrow

logger = logging.getLogger(__name__)

PAYSTACK_INITIALIZE_URL = "https://api.paystack.co/transaction/initialize"


@dataclass(frozen=True)
class PaymentLinkResult:
    reference: str
    url: str
    mode: str  # "paystack" | "mock"


def generate_reference(escrow: Escrow) -> str:
    short_id = str(escrow.id).split("-")[0]
    suffix = secrets.token_hex(3)
    return f"TB-{short_id}-{suffix}".upper()


async def create_payment_link(
    *,
    escrow: Escrow,
    settings: Settings,
    buyer_email: str | None = None,
) -> PaymentLinkResult:
    """Create a Paystack checkout URL or fall back to built-in /pay/{escrow_id}."""
    reference = generate_reference(escrow)
    mock_url = f"{settings.public_base_url}/pay/{escrow.id}"

    if not settings.has_paystack:
        return PaymentLinkResult(reference=reference, url=mock_url, mode="mock")

    email = (buyer_email or f"buyer-{escrow.buyer_id or 'demo'}@trustbot.local").strip()
    payload = {
        "email": email,
        "amount": escrow.amount_kobo,
        "currency": escrow.currency.upper(),
        "reference": reference,
        "callback_url": mock_url,
        "metadata": {
            "escrow_id": str(escrow.id),
            "chat_id": escrow.chat_id,
            "item_description": escrow.item_description,
        },
    }
    headers = {
        "Authorization": f"Bearer {settings.paystack_secret_key}",
        "Content-Type": "application/json",
    }

    try:
        async with httpx.AsyncClient(timeout=15.0) as client:
            response = await client.post(
                PAYSTACK_INITIALIZE_URL, json=payload, headers=headers
            )
            response.raise_for_status()
            data = response.json()
            auth_url = data.get("data", {}).get("authorization_url")
            if data.get("status") and auth_url:
                return PaymentLinkResult(
                    reference=reference, url=str(auth_url), mode="paystack"
                )
            logger.warning("Paystack returned unexpected payload: %s", data)
    except Exception as exc:
        logger.warning(
            "Paystack initialize failed (%s); falling back to mock checkout URL.", exc
        )

    return PaymentLinkResult(reference=reference, url=mock_url, mode="mock")


def compute_paystack_signature(raw_body: bytes, secret_key: str) -> str:
    """Compute HMAC-SHA512 hex digest matching Paystack's x-paystack-signature header."""
    return hmac.new(
        secret_key.encode("utf-8"), raw_body, hashlib.sha512
    ).hexdigest()


def verify_paystack_signature(
    raw_body: bytes, signature: str | None, secret_key: str
) -> bool:
    """Constant-time verification of Paystack's webhook signature."""
    if not signature or not secret_key:
        return False
    expected = compute_paystack_signature(raw_body, secret_key)
    return hmac.compare_digest(expected, signature.strip().lower())
