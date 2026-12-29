"""Environment configuration validated with Pydantic."""

from __future__ import annotations

import os
from functools import lru_cache

from dotenv import load_dotenv
from pydantic import BaseModel, Field

load_dotenv()


def _parse_bool(value: str | None, default: bool) -> bool:
    if value is None or value == "":
        return default
    return value.strip().lower() in {"1", "true", "yes", "on"}


class Settings(BaseModel):
    """Typed runtime settings loaded from environment variables."""

    telegram_bot_token: str = Field(default="")
    polling: bool = Field(default=True)
    webhook_url: str = Field(default="")
    webhook_secret: str = Field(default="")

    google_api_key: str = Field(default="")
    gemini_model: str = Field(default="gemini-2.5-flash")

    port: int = Field(default=8000, ge=1, le=65535)
    public_base_url: str = Field(default="http://localhost:8000")

    use_mock_db: bool = Field(default=True)
    database_url: str = Field(default="postgresql://postgres:postgres@localhost:5432/trustbot")

    paystack_secret_key: str = Field(default="")

    @property
    def has_paystack(self) -> bool:
        return bool(self.paystack_secret_key.strip())

    @property
    def has_gemini(self) -> bool:
        return bool(self.google_api_key.strip())

    @classmethod
    def from_env(cls) -> "Settings":
        port_raw = os.getenv("PORT", "8000").strip() or "8000"
        port = int(port_raw)
        public_base = (os.getenv("PUBLIC_BASE_URL") or f"http://localhost:{port}").rstrip("/")

        # Support all common Gemini env var names so existing .env files work seamlessly.
        google_key = (
            os.getenv("GOOGLE_API_KEY")
            or os.getenv("GEMINI_API_KEY")
            or os.getenv("GOOGLE_GENERATIVE_AI_API_KEY")
            or ""
        ).strip()

        model = (os.getenv("GEMINI_MODEL") or "gemini-2.5-flash").strip()
        for prefix in ("google-gla:", "google-vertex:", "google-cloud:", "google:"):
            if model.startswith(prefix):
                model = model[len(prefix) :]
                break

        return cls(
            telegram_bot_token=(os.getenv("TELEGRAM_BOT_TOKEN") or "").strip(),
            polling=_parse_bool(os.getenv("POLLING"), default=True),
            webhook_url=(os.getenv("WEBHOOK_URL") or "").strip().rstrip("/"),
            webhook_secret=(os.getenv("WEBHOOK_SECRET") or "").strip(),
            google_api_key=google_key,
            gemini_model=model,
            port=port,
            public_base_url=public_base,
            use_mock_db=_parse_bool(os.getenv("USE_MOCK_DB"), default=True),
            database_url=(
                os.getenv("DATABASE_URL") or "postgresql://postgres:postgres@localhost:5432/trustbot"
            ).strip(),
            paystack_secret_key=(os.getenv("PAYSTACK_SECRET_KEY") or "").strip(),
        )


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    """Return cached runtime settings."""
    return Settings.from_env()
