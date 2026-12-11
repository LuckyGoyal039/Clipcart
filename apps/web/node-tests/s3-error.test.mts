/** The seed helpers' S3 failure text: status, <Code>, <Message>, clock gap, and never a key id or signature. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { s3FailureText } from "../e2e/support/s3-error";

const xml = (inner: string) => `<?xml version="1.0" encoding="UTF-8"?><Error>${inner}<RequestId>abc</RequestId></Error>`;

test("status, code and message", () => {
  const t = s3FailureText(403, xml("<Code>AccessDenied</Code><Message>Access Denied</Message>"));
  assert.equal(t, 'HTTP 403, S3 AccessDenied, "Access Denied"');
});

test("never leaks the key id, signature or string to sign", () => {
  const t = s3FailureText(
    403,
    xml(
      "<Code>SignatureDoesNotMatch</Code><Message>The request signature we calculated does not match</Message>" +
        "<AWSAccessKeyId>fakeKeyId0123456789abcd</AWSAccessKeyId><StringToSign>AWS4-HMAC-SHA256 secret</StringToSign>" +
        "<SignatureProvided>0123456789abcdef0123456789abcdef</SignatureProvided>",
    ),
  );
  assert.match(t, /SignatureDoesNotMatch/);
  assert.doesNotMatch(t, /fakeKeyId|0123456789abcdef|StringToSign|AWS4/);
});

test("a token-like string inside the message is redacted", () => {
  const t = s3FailureText(403, xml("<Code>InvalidAccessKeyId</Code><Message>Key fakeKeyId0123456789abcd is unknown</Message>"));
  assert.equal(t, 'HTTP 403, S3 InvalidAccessKeyId, "Key [redacted] is unknown"');
});

test("clock gap from the Date header", () => {
  const now = Date.parse("2026-12-10T07:45:00Z");
  const t = s3FailureText(403, xml("<Code>RequestTimeTooSkewed</Code>"), "Thu, 10 Dec 2026 07:55:00 GMT", now);
  assert.equal(t, "HTTP 403, S3 RequestTimeTooSkewed, store clock 600s from ours");
});

test("non-XML and empty bodies", () => {
  assert.equal(s3FailureText(403, "Forbidden"), "HTTP 403, no S3 <Code> in the body");
  assert.equal(s3FailureText(500, ""), "HTTP 500, empty body");
});
