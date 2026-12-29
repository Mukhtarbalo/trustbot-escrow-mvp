# TrustBot — Autonomous AI Escrow & Dispute Mediation Agent

TrustBot is an autonomous, strictly impartial AI escrow officer and dispute mediator that operates directly inside **Telegram group chats** between a Buyer and a Seller.

No heavy frontend required — Telegram group chats, inline buttons, and a lightweight 1-click mock checkout page (`/pay/:escrowId`) power the entire flow.

## Core State Machine

```mermaid
flowchart LR
    D[DRAFTING] --> AA[AWAITING_AGREEMENT]
    AA -->|"Both Buyer & Seller Agree"| AP[AWAITING_PAYMENT]
    AP -->|"Paystack Webhook / Mock Checkout / /demo_pay"| F[FUNDED]
    F -->|"Seller Ships"| ID[IN_DELIVERY]
    F -->|"Buyer Releases"| R[RELEASED]
    ID -->|"Buyer Releases"| R
    F -->|"Issue / Photo"| DI[DISPUTED]
    ID -->|"Issue / Photo"| DI
    DI -->|"Both Accept Release"| R
    DI -->|"Both Accept Refund"| RF[REFUNDED]
```

### Security Guardrails
- The LLM can **never** mark an escrow as `FUNDED`, `RELEASED`, or `REFUNDED` from plain text alone.
- Both Buyer and Seller must click their respective inline **Agree** buttons before moving to `AWAITING_PAYMENT`.
- Only the **Buyer** can click **Confirm Delivery & Release**.
- Paystack webhooks are verified with constant-time **HMAC-SHA512** (`x-paystack-signature`).

## Repository Structure

This repository contains two complete implementations sharing the same PostgreSQL schema and state machine:

### 1. TypeScript MVP (Primary — `src/`)
- `src/index.ts` — Hono HTTP server + `grammY` bot lifecycle (polling or webhook) + mock checkout (`/pay/:escrowId`) + Paystack webhook (`/webhooks/paystack`)
- `src/config.ts` — Zod-validated environment configuration
- `src/db/schema.sql` — PostgreSQL schema (`users`, `escrows`, `disputes`, `escrow_events`)
- `src/db/store.ts` — Repository layer supporting PostgreSQL (`pg`) and in-memory mock DB (`USE_MOCK_DB=true`)
- `src/agent/systemPrompt.ts` — Impartial escrow officer system prompt
- `src/agent/tools.ts` — 5 Vercel AI SDK tools with Zod validation (`create_or_update_escrow`, `generate_payment_link`, `mark_as_shipped`, `open_dispute`, `propose_dispute_resolution`)
- `src/agent/orchestrator.ts` — Sliding-window context (last 20 messages; last 15 for multimodal photo mediation) on `gemini-2.5-flash`
- `src/bot/cards.ts` — HTML-formatted Telegram cards & inline keyboards
- `src/bot/handlers.ts` — Slash commands (`/start`, `/status`, `/demo_pay`, `/reset`), text & photo listeners, callback handlers
- `src/payments/paystack.ts` — Paystack Test Mode initializer + HMAC-SHA512 verifier
- `tests/escrow.test.ts` — End-to-end state machine, dispute, and Paystack tests

### 2. Python Port (`trustbot/`)
- `trustbot/main.py` — FastAPI server + `python-telegram-bot` + Paystack webhook + mock checkout
- `trustbot/agent/` — PydanticAI (`GoogleModel` + `GoogleProvider`) agent, prompt, and 5 typed tools
- `trustbot/bot/` — Telegram HTML cards and async handlers
- `trustbot/db/` — PostgreSQL (`asyncpg`) + in-memory mock store
- `trustbot/payments/paystack.py` — Paystack client + HMAC-SHA512 verifier
- `tests/test_escrow.py` — Pytest suite (5 tests)

## Quickstart (TypeScript)

```bash
# 1. Install dependencies
npm install

# 2. Copy environment template
cp .env.example .env

# 3. Fill in TELEGRAM_BOT_TOKEN and GOOGLE_GENERATIVE_AI_API_KEY
#    Leave POLLING=true and USE_MOCK_DB=true for instant local demos

# 4. Run in dev mode with hot reload
npm run dev
```

## Quickstart (Python)

```bash
# 1. Create and activate virtualenv
python -m venv .venv
# Windows PowerShell: .\.venv\Scripts\Activate.ps1
# macOS/Linux:        source .venv/bin/activate

# 2. Install dependencies
pip install -r requirements.txt

# 3. Configure .env (TELEGRAM_BOT_TOKEN + GOOGLE_API_KEY or GOOGLE_GENERATIVE_AI_API_KEY)

# 4. Run FastAPI + Telegram polling
uvicorn trustbot.main:app --host 0.0.0.0 --port 8000 --reload
```

## Live Hackathon Demo Script (2 Minutes)

1. **Setup:** Create a Telegram group with Buyer, Seller, and TrustBot. Send `/start`.
2. **Natural-Language Drafting:** Buyer types:
   > *"Let's do ₦150,000 for the iPhone 13 Pro 256GB. Must be unlocked, battery health ≥ 85%, and no screen cracks."*
   TrustBot extracts the terms, converts to `15000000` kobo, and posts an **Escrow Draft Card**.
3. **Dual Agreement:** Buyer taps **Agree as Buyer**, Seller taps **Agree as Seller**. Status transitions to `AWAITING_PAYMENT` and generates a payment link (Paystack Test Mode or `/pay/:escrowId`).
4. **Fund Escrow:** Either click the checkout link and pay, or run **`/demo_pay`** to simulate a verified Paystack webhook instantly.
5. **Shipping:** Seller types:
   > *"Shipped via GIG Logistics, waybill #GIG-9910."*
   TrustBot transitions the escrow to `IN_DELIVERY`.
6. **Multimodal Dispute Mediation:** Buyer uploads a photo of a damaged/wrong item with caption *"Screen is cracked on arrival."* TrustBot downloads the highest-res image, compares it against `agreed_conditions` + the last 15 chat messages using `gemini-2.5-flash`, and posts a **Dispute Verdict Card** with `[✅ Accept Resolution]` and `[⚖️ Escalate to Human]`.
7. **Finalize & Audit:** Both parties tap **Accept Resolution** to finalize `REFUNDED` or `RELEASED`. Run **`/status`** to inspect the escrow card and the last 5 timestamped entries from `escrow_events`.

## Commands

| Command | Description |
| --- | --- |
| `/start` | Introduces TrustBot and verifies it is inside a group chat |
| `/status` | Displays the current escrow card + last 5 audit log events |
| `/demo_pay` | Simulates a verified Paystack webhook for `AWAITING_PAYMENT` escrows |
| `/reset` | Clears the current chat's active escrow and conversation window |

## Verification

```bash
# TypeScript
npm run typecheck
npm run build
npm test

# Python
pytest -v
```
