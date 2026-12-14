"""Cloud worker settings, read from the process environment (the Modal Secret `clipcart` of the environment).

Never reads a .env file. Secret values have repr=False and are never printed or logged.
"""

from __future__ import annotations

import os
from collections.abc import Mapping
from dataclasses import dataclass, field
from decimal import Decimal, InvalidOperation

from clipcart_worker.cloud.constants import DEFAULT_DAILY_BUDGET_USD, DEFAULT_MONTHLY_BUDGET_USD

DB_KEYS: tuple[str, ...] = ("DATABASE_URL",)
S3_KEYS: tuple[str, ...] = ("S3_ENDPOINT", "S3_REGION", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY", "S3_BUCKET")
WAKE_KEYS: tuple[str, ...] = ("MODAL_WAKE_TOKEN",)
STAGES: tuple[str, ...] = ("dev", "prod")

_ATTR = {
    "DATABASE_URL": "database_url",
    "S3_ENDPOINT": "s3_endpoint",
    "S3_REGION": "s3_region",
    "S3_ACCESS_KEY_ID": "s3_access_key_id",
    "S3_SECRET_ACCESS_KEY": "s3_secret_access_key",
    "S3_BUCKET": "s3_bucket",
    "MODAL_WAKE_TOKEN": "wake_token",
}


class CloudConfigError(Exception):
    """Missing or invalid settings. Carries key names only, never values."""

    def __init__(self, missing: list[str] | None = None, invalid: list[str] | None = None) -> None:
        self.missing = list(missing or [])
        self.invalid = list(invalid or [])
        super().__init__(f"cloud worker settings: missing={self.missing} invalid={self.invalid}")


@dataclass(frozen=True)
class CloudSettings:
    database_url: str = field(default="", repr=False)
    s3_endpoint: str = field(default="", repr=False)
    s3_region: str = ""
    s3_access_key_id: str = field(default="", repr=False)
    s3_secret_access_key: str = field(default="", repr=False)
    s3_bucket: str = field(default="", repr=False)
    wake_token: str = field(default="", repr=False)
    daily_budget_usd: Decimal = DEFAULT_DAILY_BUDGET_USD
    monthly_budget_usd: Decimal = DEFAULT_MONTHLY_BUDGET_USD
    stage: str = ""  # CLIPCART_ENV: dev | prod ("" = not set)
    modal_env: str = ""  # the Modal environment this container runs in ("" off Modal)
    claim_email_like: str = ""  # CLAIM_EMAIL_LIKE (dev only): only jobs of matching users (queue_sql.SCOPE_SQL)
    video_engine: str = ""  # CLIPCART_VIDEO_ENGINE ("" = kenburns): the media pool's engine, and its budget reserve
    tts_engine: str = ""  # CLIPCART_TTS_ENGINE ("" = tones): talking videos' voice, part of the media reserve
    talking_engine: str = ""  # CLIPCART_TALKING_ENGINE ("" = audiopulse): talking engine, part of the media reserve

    @classmethod
    def from_environ(cls, env: Mapping[str, str] | None = None) -> CloudSettings:
        env = os.environ if env is None else env
        values = {attr: (env.get(key) or "").strip() for key, attr in _ATTR.items()}
        stage = (env.get("CLIPCART_ENV") or "").strip()
        if stage and stage not in STAGES:
            raise CloudConfigError(invalid=["CLIPCART_ENV"])
        modal_env = (env.get("CLIPCART_MODAL_ENV") or env.get("MODAL_ENVIRONMENT") or "").strip()
        return cls(**values, daily_budget_usd=_budget(env, "DAILY_BUDGET_USD", DEFAULT_DAILY_BUDGET_USD),
                   monthly_budget_usd=_budget(env, "MONTHLY_BUDGET_USD", DEFAULT_MONTHLY_BUDGET_USD), stage=stage,
                   modal_env=modal_env, claim_email_like=(env.get("CLAIM_EMAIL_LIKE") or "").strip(),
                   video_engine=(env.get("CLIPCART_VIDEO_ENGINE") or "").strip(),
                   tts_engine=(env.get("CLIPCART_TTS_ENGINE") or "").strip(),
                   talking_engine=(env.get("CLIPCART_TALKING_ENGINE") or "").strip())

    def over_budget(self, spent_today: Decimal, spent_month: Decimal, reserve: Decimal = Decimal(0)) -> str | None:
        """'daily' / 'monthly' when that budget is used up (or `reserve` no longer fits under it), else None (the
        monthly one wins: it lasts longer)."""
        if spent_month + reserve >= self.monthly_budget_usd:
            return "monthly"
        if spent_today + reserve >= self.daily_budget_usd:
            return "daily"
        return None

    def check_stage(self) -> None:
        """Inside Modal, the Secret's CLIPCART_ENV must be set and match the environment the app was deployed to
        (CLIPCART_MODAL_ENV, baked in by cloud_app at deploy time; else Modal's MODAL_ENVIRONMENT): the dev app
        never runs on the production database, and the other way round. Off Modal (tests) it is skipped."""
        if not self.modal_env:
            return
        expected = {"dev": "dev", "main": "prod"}.get(self.modal_env)
        if not self.stage or self.stage != expected:
            raise CloudConfigError(invalid=["CLIPCART_ENV"])
        if self.claim_email_like and self.stage == "prod":
            raise CloudConfigError(invalid=["CLAIM_EMAIL_LIKE"])  # production serves every user

    def require(self, *names: str) -> None:
        missing = [n for n in names if not getattr(self, _ATTR[n], "")]
        if missing:
            raise CloudConfigError(missing=missing)


def _budget(env: Mapping[str, str], key: str, default: Decimal) -> Decimal:
    raw = (env.get(key) or "").strip()
    if not raw:
        return default
    try:
        value = Decimal(raw)
    except InvalidOperation:
        raise CloudConfigError(invalid=[key]) from None
    if not value.is_finite() or value < 0:
        raise CloudConfigError(invalid=[key])
    return value
