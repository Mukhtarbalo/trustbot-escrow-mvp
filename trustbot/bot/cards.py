"""HTML-formatted Telegram message cards and inline keyboards for each escrow state."""

from __future__ import annotations

import html

from telegram import InlineKeyboardButton, InlineKeyboardMarkup

from trustbot.models import Dispute, DisputeVerdict, Escrow, EscrowEvent, EscrowStatus

STATUS_BADGES: dict[EscrowStatus, str] = {
    EscrowStatus.DRAFTING: "📝 DRAFTING",
    EscrowStatus.AWAITING_AGREEMENT: "🤝 AWAITING AGREEMENT",
    EscrowStatus.AWAITING_PAYMENT: "💳 AWAITING PAYMENT",
    EscrowStatus.FUNDED: "🔒 FUNDED (HELD IN ESCROW)",
    EscrowStatus.IN_DELIVERY: "🚚 IN DELIVERY",
    EscrowStatus.DISPUTED: "⚠️ DISPUTED",
    EscrowStatus.RELEASED: "✅ RELEASED",
    EscrowStatus.REFUNDED: "↩️ REFUNDED",
}

VERDICT_LABELS: dict[DisputeVerdict, str] = {
    DisputeVerdict.FULL_REFUND: "↩️ FULL REFUND TO BUYER",
    DisputeVerdict.PARTIAL_REFUND: "⚖️ PARTIAL REFUND SPLIT",
    DisputeVerdict.RELEASE_TO_SELLER: "✅ RELEASE TO SELLER",
}


def _esc(text: str | None) -> str:
    return html.escape(text or "")


def _short_id(escrow: Escrow) -> str:
    return str(escrow.id).split("-")[0].upper()


def _conditions_block(escrow: Escrow) -> str:
    if not escrow.agreed_conditions:
        return "<i>None specified yet</i>"
    return "\n".join(f"• {_esc(cond)}" for cond in escrow.agreed_conditions)


def build_escrow_card(
    escrow: Escrow,
    dispute: Dispute | None = None,
    events: list[EscrowEvent] | None = None,
) -> tuple[str, InlineKeyboardMarkup | None]:
    """Render an HTML message + inline keyboard tailored to the escrow's current state."""
    badge = STATUS_BADGES.get(escrow.status, escrow.status.value)
    lines = [
        f"🛡 <b>TrustBot Escrow #{_short_id(escrow)}</b>",
        f"<b>Status:</b> {badge}",
        f"<b>Item:</b> {_esc(escrow.item_description)}",
        f"<b>Amount:</b> <code>{_esc(escrow.formatted_amount)}</code>",
    ]
    if escrow.delivery_deadline:
        lines.append(f"<b>Deadline:</b> {_esc(escrow.delivery_deadline)}")
    lines.append(f"<b>Conditions:</b>\n{_conditions_block(escrow)}")

    if escrow.status in {EscrowStatus.DRAFTING, EscrowStatus.AWAITING_AGREEMENT}:
        b_mark = "✅" if escrow.buyer_agreed else "⏳"
        s_mark = "✅" if escrow.seller_agreed else "⏳"
        lines.append("")
        lines.append(f"<b>Agreement:</b> {b_mark} Buyer | {s_mark} Seller")
        lines.append("<i>Both parties must tap Agree below before payment opens.</i>")

    if escrow.status == EscrowStatus.AWAITING_PAYMENT:
        lines.append("")
        if escrow.payment_url:
            lines.append("💳 <b>Payment link is ready.</b> Buyer can pay using the button below.")
        else:
            lines.append("Both parties agreed! Tap below to generate the escrow payment link.")
        lines.append("<i>Demo tip: run /demo_pay to simulate a verified Paystack webhook.</i>")

    if escrow.status == EscrowStatus.FUNDED:
        lines.append("")
        lines.append("🔒 Funds are securely held in escrow. Seller may now ship the item.")
        if escrow.payment_reference:
            lines.append(f"<b>Ref:</b> <code>{_esc(escrow.payment_reference)}</code>")

    if escrow.status == EscrowStatus.IN_DELIVERY:
        lines.append("")
        lines.append(f"🚚 <b>Tracking:</b> {_esc(escrow.tracking_note or 'In transit')}")
        lines.append("Buyer: inspect upon arrival, then tap <b>Confirm Delivery & Release</b>.")

    if escrow.status == EscrowStatus.DISPUTED and dispute:
        lines.append("")
        lines.append(f"⚠️ <b>Dispute Reason:</b> {_esc(dispute.reason)}")
        if dispute.evidence_urls:
            lines.append(f"<b>Evidence files:</b> {len(dispute.evidence_urls)}")
        if dispute.ai_verdict:
            lines.append("")
            lines.append("<b>AI Mediation Verdict:</b>")
            lines.append(
                f"{VERDICT_LABELS[dispute.ai_verdict]} "
                f"(<code>{dispute.refund_percent or 0}% refund</code>)"
            )
            if dispute.ai_reasoning:
                lines.append(f"<i>{_esc(dispute.ai_reasoning)}</i>")
            b_acc = "✅" if dispute.buyer_accepted else "⏳"
            s_acc = "✅" if dispute.seller_accepted else "⏳"
            lines.append(f"<b>Accepted:</b> {b_acc} Buyer | {s_acc} Seller")
            if dispute.escalated_to_human:
                lines.append("🧑‍⚖️ <b>Escalated to human arbitrator.</b>")
        else:
            lines.append("<i>Upload a photo of the item/evidence to trigger AI mediation.</i>")

    if events:
        lines.append("")
        lines.append("<b>Recent Events:</b>")
        for ev in events[:5]:
            ts = ev.created_at.strftime("%H:%M:%S UTC")
            lines.append(f"• <code>{ts}</code> — {_esc(ev.event_type)}")

    keyboard = _build_keyboard(escrow, dispute)
    return "\n".join(lines), keyboard


def _build_keyboard(
    escrow: Escrow, dispute: Dispute | None = None
) -> InlineKeyboardMarkup | None:
    eid = str(escrow.id)
    rows: list[list[InlineKeyboardButton]] = []

    if escrow.status in {EscrowStatus.DRAFTING, EscrowStatus.AWAITING_AGREEMENT}:
        b_label = "✅ Buyer Agreed" if escrow.buyer_agreed else "👍 Buyer Agree"
        s_label = "✅ Seller Agreed" if escrow.seller_agreed else "👍 Seller Agree"
        rows.append(
            [
                InlineKeyboardButton(b_label, callback_data=f"ag:b:{eid}"),
                InlineKeyboardButton(s_label, callback_data=f"ag:s:{eid}"),
            ]
        )
    elif escrow.status == EscrowStatus.AWAITING_PAYMENT:
        if escrow.payment_url:
            rows.append([InlineKeyboardButton("💳 Pay Escrow Now", url=escrow.payment_url)])
        else:
            rows.append(
                [InlineKeyboardButton("🔗 Generate Payment Link", callback_data=f"pay:{eid}")]
            )
    elif escrow.status in {EscrowStatus.FUNDED, EscrowStatus.IN_DELIVERY}:
        rows.append(
            [
                InlineKeyboardButton(
                    "✅ Confirm Delivery & Release", callback_data=f"rel:{eid}"
                )
            ]
        )
        rows.append(
            [InlineKeyboardButton("⚠️ Open Dispute", callback_data=f"dsp:{eid}")]
        )
    elif escrow.status == EscrowStatus.DISPUTED and dispute and dispute.ai_verdict:
        if not dispute.escalated_to_human:
            rows.append(
                [
                    InlineKeyboardButton("✅ Accept Resolution", callback_data=f"acc:{eid}"),
                    InlineKeyboardButton(
                        "⚖️ Escalate to Human", callback_data=f"esc:{eid}"
                    ),
                ]
            )

    return InlineKeyboardMarkup(rows) if rows else None


def build_verdict_card(
    escrow: Escrow, dispute: Dispute
) -> tuple[str, InlineKeyboardMarkup | None]:
    """Dedicated Dispute Verdict Card rendered right after multimodal photo review."""
    verdict = dispute.ai_verdict or DisputeVerdict.PARTIAL_REFUND
    refund_pct = dispute.refund_percent if dispute.refund_percent is not None else 0
    seller_pct = 100 - refund_pct

    lines = [
        f"⚖️ <b>TrustBot Dispute Verdict — Escrow #{_short_id(escrow)}</b>",
        f"<b>Recommendation:</b> {VERDICT_LABELS[verdict]}",
        f"<b>Split:</b> Buyer {refund_pct}% | Seller {seller_pct}%",
        "",
        f"<b>Reasoning:</b>\n{_esc(dispute.ai_reasoning or 'Based on submitted photo evidence and agreed terms.')}",
        "",
        "<i>Both parties must tap Accept Resolution to finalize funds automatically.</i>",
    ]
    return "\n".join(lines), _build_keyboard(escrow, dispute)
