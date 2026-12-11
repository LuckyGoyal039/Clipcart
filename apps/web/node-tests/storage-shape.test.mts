/** The storage report's key shapes, id shortening and S3 error sorting: never a full id, key or message. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyError, errorText, keyShape, shortId } from "../e2e/support/storage-shape.ts";

test("hides user, character, generation and video ids", () => {
  assert.equal(keyShape("u/Xy12abc/c/char9/photos/p1.webp"), "u/<id>/c/<id>/photos/…");
  assert.equal(keyShape("u/Xy12abc/c/char9/gen/g77/img.png", 6), "u/<id>/c/<id>/gen/<id>/…");
  assert.equal(keyShape("u/Xy12abc/vid/v1/out.mp4"), "u/<id>/vid/<id>/…");
});

test("hides id-shaped folders outside u/ and top-level files", () => {
  assert.equal(keyShape("tmp/0f3e2d1c-aaaa-bbbb-cccc-123456789abc/x.bin"), "tmp/<id>/…");
  assert.equal(keyShape("readme.txt"), "(top level)");
});

test("short ids keep 4 characters", () => {
  assert.equal(shortId("abcdefghijkl"), "abcd…");
  assert.equal(shortId("abc"), "<id>");
});

test("sorts errors into unsupported, none and error", () => {
  assert.equal(classifyError({ name: "NotImplemented", $metadata: { httpStatusCode: 501 } }), "unsupported");
  assert.equal(classifyError({ name: "Unknown", $metadata: { httpStatusCode: 405 } }), "unsupported");
  assert.equal(classifyError({ name: "NoSuchLifecycleConfiguration", $metadata: { httpStatusCode: 404 } }), "none");
  assert.equal(classifyError({ name: "AccessDenied", $metadata: { httpStatusCode: 403 } }), "error");
});

test("error text keeps name, code and status only", () => {
  const e = { name: "QuotaExceeded", message: "https://x/?X-Amz-Signature=secret", $metadata: { httpStatusCode: 403 } };
  assert.equal(errorText(e), "QuotaExceeded HTTP 403");
  assert.equal(errorText({ name: "a b <script>", Code: "Weird" }), "error Weird");
});
