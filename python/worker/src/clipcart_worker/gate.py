"""Gate G: the paid phase is open only when the owner sets CLIPCART_ALLOW_PAID=1 in their own shell.

It is never committed and never read from a .env file. Exactly the string "1" opens it.
"""

from __future__ import annotations

import os
from typing import Final

ENV_VAR: Final[str] = "CLIPCART_ALLOW_PAID"


class PaidGateClosed(RuntimeError):
    """Raised when paid (Modal) code is reached before Gate G is opened."""


def paid_gate_open() -> bool:
    return os.environ.get(ENV_VAR) == "1"
