"""Cloud worker settings, read from the process environment (the Modal Secret `clipcart-dev`).

Never reads a .env file. Secret values have repr=False and are never printed or logged.
"""

from __future__ import annotations

import os
from collections.abc import Mapping
from dataclasses import dataclass, field
from decimal import Decimal, InvalidOperation

from clipcart_worker.cloud.constants import DEFAULT_DAILY_BUDGET_USD

DB_KEYS: tuple[str, ...] = ("DATABASE_URL",)
S3_KEYS: tuple[str, ...] = ("S3_ENDPOINT", "S3_REGION", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY", "S3_BUCKET")
WAKE_KEYS: tuple[str, ...] = ("MODAL_WAKE_TOKEN",)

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

    @classmethod
    def from_environ(cls, env: Mapping[str, str] | None = None) -> CloudSettings:
        env = os.environ if env is None else env
        values = {attr: (env.get(key) or "").strip() for key, attr in _ATTR.items()}
        raw_budget = (env.get("DAILY_BUDGET_USD") or "").strip()
        budget = DEFAULT_DAILY_BUDGET_USD
        if raw_budget:
            try:
                budget = Decimal(raw_budget)
            except InvalidOperation:
                raise CloudConfigError(invalid=["DAILY_BUDGET_USD"]) from None
            if not budget.is_finite() or budget < 0:
                raise CloudConfigError(invalid=["DAILY_BUDGET_USD"])
        return cls(**values, daily_budget_usd=budget)

    def require(self, *names: str) -> None:
        missing = [n for n in names if not getattr(self, _ATTR[n], "")]
        if missing:
            raise CloudConfigError(missing=missing)
