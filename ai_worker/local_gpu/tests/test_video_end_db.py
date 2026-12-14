"""V3 end frame lookup (videos_db.load_end_source) against the real dev Postgres (opt-in: `pytest -m db`).

Safety: every row hangs off two test users e2e-v3-vdb-<ts>-{a,b}@test.clipcart.local, deleted at the end by exact
id (the user delete cascades characters, photos, generations and images). No objects are written to storage.
DATABASE_URL comes from CLIPCART_ENV_FILE and is never printed.
"""

from __future__ import annotations

import json
import time
import uuid
from pathlib import Path

import pytest

from clipcart_core.video.api import EndFrameRef
from clipcart_local.videos_db import VideoRepo

pytestmark = [pytest.mark.db, pytest.mark.timeout(300)]

RUN = uuid.uuid4().hex[:8]


def _db_url() -> str | None:
    from clipcart_local.config import default_env_file, load_env

    path = default_env_file()
    if not Path(path).is_file():
        return None
    return load_env(Path(path)).get("DATABASE_URL")


@pytest.fixture(scope="module")
def conn():
    from clipcart_local import db

    url = _db_url()
    if not url:
        pytest.skip("no DATABASE_URL in the env file")
    c = db.connect(url)
    if c.execute("SELECT to_regclass('videos') AS r").fetchone()["r"] is None:
        c.close()
        pytest.skip("the videos migration is not applied")
    yield c
    c.close()


def _user(conn, tag: str) -> dict:
    ts = int(time.time() * 1000)
    uid = f"e2e-v3-vdb-{ts}-{RUN}-{tag}"
    conn.execute('INSERT INTO "user" (id, name, email) VALUES (%s, %s, %s)',
                 (uid, "v3 end frame db test", f"{uid}@test.clipcart.local"))
    chars = [conn.execute("INSERT INTO characters (user_id, name, consent_version, consent_accepted_at) "
                          "VALUES (%s,%s,'v',now()) RETURNING id", (uid, f"v3-{tag}-{i}-{ts}")).fetchone()["id"]
             for i in range(2)]
    return {"uid": uid, "chars": chars}


def _image(conn, u: dict, char) -> tuple[str, str, str]:
    g = conn.execute(
        """INSERT INTO generations (user_id, character_id, base_model, face_method, prompt, seed, settings, status)
           VALUES (%s,%s,'sdxl','prompt_only','v3 end',1,%s,'succeeded') RETURNING id""",
        (u["uid"], char, json.dumps({"steps": 1, "guidanceScale": 1, "width": 512, "height": 512,
                                     "identityStrength": 0.8, "loraStrength": 0.8}))).fetchone()["id"]
    key = f"u/{u['uid']}/c/{char}/gen/{g}/0.webp"
    img = conn.execute(
        """INSERT INTO generation_images (generation_id, position, seed, storage_key, thumb_key, width, height,
                                          face_detected) VALUES (%s,0,1,%s,%s,512,512,true) RETURNING id""",
        (g, key, key.replace(".webp", "-thumb.webp"))).fetchone()["id"]
    return str(g), str(img), key


def _photo(conn, u: dict, char, status: str = "accepted") -> tuple[str, str]:
    pid = uuid.uuid4()
    key = f"u/{u['uid']}/c/{char}/photos/{pid}.webp"
    conn.execute("INSERT INTO character_photos (id, character_id, storage_key, content_type, size_bytes, status) "
                 "VALUES (%s,%s,%s,'image/webp',100,%s)", (pid, char, key, status))
    return str(pid), key


@pytest.fixture(scope="module")
def world(conn):
    a = _user(conn, "a")
    try:
        b = _user(conn, "b")
        try:
            yield {"a": a, "b": b}
        finally:
            conn.execute('DELETE FROM "user" WHERE id = %s', (b["uid"],))
    finally:
        conn.execute('DELETE FROM "user" WHERE id = %s', (a["uid"],))


def _video(u: dict, char_index: int = 0) -> dict:
    return {"user_id": u["uid"], "character_id": u["chars"][char_index]}


def test_own_image_and_own_photo_give_their_keys(conn, world):
    a = world["a"]
    repo = VideoRepo(conn, "v3-db-test:1")
    g, img, key = _image(conn, a, a["chars"][0])
    pid, pkey = _photo(conn, a, a["chars"][0])
    assert repo.load_end_source(_video(a), EndFrameRef("generation_image", image_id=img, generation_id=g)) == key
    assert repo.load_end_source(_video(a), EndFrameRef("character_photo", photo_id=pid)) == pkey


def test_another_users_image_or_photo_is_none(conn, world):
    a, b = world["a"], world["b"]
    repo = VideoRepo(conn, "v3-db-test:1")
    _g, img, _ = _image(conn, b, b["chars"][0])
    pid, _ = _photo(conn, b, b["chars"][0])
    assert repo.load_end_source(_video(a), EndFrameRef("generation_image", image_id=img)) is None
    assert repo.load_end_source(_video(a), EndFrameRef("character_photo", photo_id=pid)) is None


def test_same_user_other_character_is_none(conn, world):
    a = world["a"]
    repo = VideoRepo(conn, "v3-db-test:1")
    _g, img, _ = _image(conn, a, a["chars"][1])
    pid, _ = _photo(conn, a, a["chars"][1])
    assert repo.load_end_source(_video(a, 0), EndFrameRef("generation_image", image_id=img)) is None
    assert repo.load_end_source(_video(a, 0), EndFrameRef("character_photo", photo_id=pid)) is None
    # ...and found for a video of that character
    assert repo.load_end_source(_video(a, 1), EndFrameRef("character_photo", photo_id=pid)) is not None


def test_deleted_generation_or_photo_is_none(conn, world):
    a = world["a"]
    repo = VideoRepo(conn, "v3-db-test:1")
    g, img, _ = _image(conn, a, a["chars"][0])
    pid, _ = _photo(conn, a, a["chars"][0])
    conn.execute("DELETE FROM generations WHERE id = %s", (g,))
    conn.execute("DELETE FROM character_photos WHERE id = %s", (pid,))
    assert repo.load_end_source(_video(a), EndFrameRef("generation_image", image_id=img)) is None
    assert repo.load_end_source(_video(a), EndFrameRef("character_photo", photo_id=pid)) is None
    assert repo.load_end_source(_video(a), EndFrameRef("character_photo", photo_id=str(uuid.uuid4()))) is None
