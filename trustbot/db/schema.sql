-- TrustBot PostgreSQL Schema (compatible with Supabase & standard PostgreSQL)
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS users (
  telegram_user_id BIGINT PRIMARY KEY,
  username TEXT,
  first_name TEXT,
  email TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_users_username_lower
  ON users (LOWER(username));

CREATE TABLE IF NOT EXISTS escrows (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  chat_id BIGINT NOT NULL,
  status TEXT NOT NULL CHECK (
    status IN (
      'DRAFTING',
      'AWAITING_AGREEMENT',
      'AWAITING_PAYMENT',
      'FUNDED',
      'IN_DELIVERY',
      'DISPUTED',
      'RELEASED',
      'REFUNDED'
    )
  ),
  buyer_id BIGINT REFERENCES users(telegram_user_id) ON DELETE SET NULL,
  seller_id BIGINT REFERENCES users(telegram_user_id) ON DELETE SET NULL,
  buyer_agreed BOOLEAN NOT NULL DEFAULT FALSE,
  seller_agreed BOOLEAN NOT NULL DEFAULT FALSE,
  item_description TEXT NOT NULL,
  amount_kobo BIGINT NOT NULL CHECK (amount_kobo > 0),
  currency TEXT NOT NULL DEFAULT 'NGN',
  agreed_conditions JSONB NOT NULL DEFAULT '[]'::jsonb,
  delivery_deadline TEXT,
  tracking_note TEXT,
  payment_reference TEXT,
  payment_url TEXT,
  card_message_id BIGINT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_escrows_chat_updated
  ON escrows (chat_id, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_escrows_payment_ref
  ON escrows (payment_reference)
  WHERE payment_reference IS NOT NULL;

CREATE TABLE IF NOT EXISTS disputes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  escrow_id UUID NOT NULL REFERENCES escrows(id) ON DELETE CASCADE,
  opened_by BIGINT REFERENCES users(telegram_user_id) ON DELETE SET NULL,
  reason TEXT NOT NULL,
  evidence_urls JSONB NOT NULL DEFAULT '[]'::jsonb,
  ai_verdict TEXT CHECK (
    ai_verdict IS NULL OR ai_verdict IN ('FULL_REFUND', 'PARTIAL_REFUND', 'RELEASE_TO_SELLER')
  ),
  refund_percent INTEGER CHECK (
    refund_percent IS NULL OR (refund_percent >= 0 AND refund_percent <= 100)
  ),
  ai_reasoning TEXT,
  buyer_accepted BOOLEAN NOT NULL DEFAULT FALSE,
  seller_accepted BOOLEAN NOT NULL DEFAULT FALSE,
  escalated_to_human BOOLEAN NOT NULL DEFAULT FALSE,
  resolved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_disputes_escrow_created
  ON disputes (escrow_id, created_at DESC);

CREATE TABLE IF NOT EXISTS escrow_events (
  id BIGSERIAL PRIMARY KEY,
  escrow_id UUID NOT NULL REFERENCES escrows(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  actor_id BIGINT,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_escrow_events_escrow_created
  ON escrow_events (escrow_id, created_at DESC, id DESC);
