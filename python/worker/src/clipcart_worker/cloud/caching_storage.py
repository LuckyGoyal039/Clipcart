"""A small LRU in front of object storage `get` (reference photos are re-read by every job of a character).

Keys are immutable storage keys, so a cached value never goes stale. Only successful gets are cached;
put and delete pass through. Duck-typed: no clipcart_local.storage import.
"""

from __future__ import annotations

from collections import OrderedDict
from typing import Any


class CachingStorage:
    def __init__(self, inner: Any, max_entries: int) -> None:
        self.inner = inner
        self.max_entries = max(0, int(max_entries))
        self._cache: OrderedDict[str, bytes] = OrderedDict()
        self.hits = 0
        self.misses = 0

    def get(self, key: str, *args: Any, **kwargs: Any) -> bytes:
        if key in self._cache:
            self._cache.move_to_end(key)
            self.hits += 1
            return self._cache[key]
        self.misses += 1
        data = self.inner.get(key, *args, **kwargs)
        if self.max_entries:
            self._cache[key] = data
            self._cache.move_to_end(key)
            while len(self._cache) > self.max_entries:
                self._cache.popitem(last=False)
        return data

    def put(self, key: str, data: bytes, content_type: str) -> None:
        self._cache.pop(key, None)
        self.inner.put(key, data, content_type)

    def delete(self, key: str) -> None:
        self._cache.pop(key, None)
        self.inner.delete(key)

    def __getattr__(self, name: str) -> Any:  # head() and anything else the inner store offers
        if name.startswith("_") or name == "inner":
            raise AttributeError(name)
        return getattr(self.inner, name)
