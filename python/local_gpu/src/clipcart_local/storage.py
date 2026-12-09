"""Object storage (S3-compatible, path-style) and the 256 px thumbnail."""

from __future__ import annotations

import io
from collections.abc import Iterator
from typing import Any, Protocol

from PIL import Image

from clipcart_local.policy import CACHE_CONTROL, THUMB_SIDE

MAX_REFERENCE_BYTES = 5_242_880
THUMB_QUALITY = 80


class Storage(Protocol):
    def get(self, key: str) -> bytes: ...

    def put(self, key: str, data: bytes, content_type: str) -> None: ...

    def delete(self, key: str) -> None: ...


class StorageError(Exception):
    """Any object storage failure (network, auth, missing object, too large)."""


class StorageNotFound(StorageError):
    """The object does not exist (404 / NoSuchKey): a fact about the object, not a transient failure."""


class S3Storage:
    def __init__(self, *, endpoint: str, region: str, access_key_id: str, secret_access_key: str, bucket: str) -> None:
        import boto3
        from botocore.config import Config

        self.bucket = bucket
        self._s3 = boto3.client(
            "s3",
            endpoint_url=endpoint,
            region_name=region,
            aws_access_key_id=access_key_id,
            aws_secret_access_key=secret_access_key,
            config=Config(
                signature_version="s3v4",
                s3={"addressing_style": "path"},
                retries={"max_attempts": 3, "mode": "standard"},
                connect_timeout=10,
                read_timeout=60,
                # Some S3-compatible stores reject the newer default CRC checksums.
                request_checksum_calculation="when_required",
                response_checksum_validation="when_required",
            ),
        )

    @classmethod
    def from_settings(cls, s: Any) -> S3Storage:
        return cls(
            endpoint=s.s3_endpoint,
            region=s.s3_region,
            access_key_id=s.s3_access_key_id,
            secret_access_key=s.s3_secret_access_key,
            bucket=s.s3_bucket,
        )

    def get(self, key: str, max_bytes: int = MAX_REFERENCE_BYTES) -> bytes:
        try:
            obj = self._s3.get_object(Bucket=self.bucket, Key=key)
            size = int(obj.get("ContentLength") or 0)
            if size > max_bytes:
                obj["Body"].close()
                raise StorageError(f"object is {size} bytes (> {max_bytes})")
            data = obj["Body"].read(max_bytes + 1)
            if len(data) > max_bytes:
                raise StorageError(f"object is larger than {max_bytes} bytes")
            return data
        except StorageError:
            raise
        except Exception as exc:  # noqa: BLE001 - botocore raises many types; all are storage failures
            err = getattr(exc, "response", None) or {}
            code = str((err.get("Error") or {}).get("Code", "")) if isinstance(err, dict) else ""
            if type(exc).__name__ == "NoSuchKey" or code in ("NoSuchKey", "404", "NotFound"):
                raise StorageNotFound("NoSuchKey") from None
            raise StorageError(type(exc).__name__) from None

    def put(self, key: str, data: bytes, content_type: str) -> None:
        try:
            self._s3.put_object(
                Bucket=self.bucket, Key=key, Body=data, ContentType=content_type, CacheControl=CACHE_CONTROL
            )
        except Exception as exc:  # noqa: BLE001
            raise StorageError(type(exc).__name__) from None

    def delete(self, key: str) -> None:
        try:
            self._s3.delete_object(Bucket=self.bucket, Key=key)
        except Exception as exc:  # noqa: BLE001
            raise StorageError(type(exc).__name__) from None

    def head(self, key: str) -> dict[str, Any]:
        r = self._s3.head_object(Bucket=self.bucket, Key=key)
        return {"ContentType": r.get("ContentType"), "CacheControl": r.get("CacheControl"), "ContentLength": r.get("ContentLength")}

    def list_prefix(self, prefix: str, max_keys: int = 20_000) -> Iterator[dict[str, Any]]:
        """Every object under `prefix` (at most `max_keys`): {key, last_modified, size}. Used by the sweeper."""
        n = 0
        try:
            pages = self._s3.get_paginator("list_objects_v2").paginate(Bucket=self.bucket, Prefix=prefix)
            for page in pages:
                for obj in page.get("Contents") or ():
                    if n >= max_keys:
                        return
                    n += 1
                    yield {"key": obj["Key"], "last_modified": obj["LastModified"], "size": int(obj.get("Size") or 0)}
        except Exception as exc:  # noqa: BLE001
            raise StorageError(type(exc).__name__) from None


def make_thumbnail(webp: bytes, side: int = THUMB_SIDE) -> tuple[bytes, int, int]:
    """WebP thumbnail whose long side is `side` px (aspect kept, never upscaled, no metadata)."""
    with Image.open(io.BytesIO(webp)) as im:
        im.load()
        rgb = im.convert("RGB")
    rgb.thumbnail((side, side), Image.Resampling.LANCZOS)
    buf = io.BytesIO()
    rgb.save(buf, format="WEBP", quality=THUMB_QUALITY, method=4)
    return buf.getvalue(), rgb.width, rgb.height
