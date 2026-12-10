/**
 * Turns a failed presigned PUT into a readable error for seed helpers: the HTTP status, the store's
 * <Code> and <Message>, and how far the store's clock is from ours. Nothing else from the body is kept:
 * an S3 error body can also carry the access key id, the signature and the string to sign, and the URL
 * holds the signature, so neither is ever put in the message.
 */

const tag = (xml: string, name: string) => xml.match(new RegExp(`<${name}>([^<]{0,300})</${name}>`))?.[1]?.trim();

/** Drops anything shaped like a key, signature or long token, and caps the length. */
const scrub = (s: string) => s.replace(/[A-Za-z0-9+/=_-]{20,}/g, "[redacted]").slice(0, 200);

export function s3FailureText(status: number, body: string, serverDate?: string | null, now = Date.now()): string {
  const parts = [`HTTP ${status}`];
  const code = tag(body, "Code");
  const message = tag(body, "Message");
  if (code) parts.push(`S3 ${/^[A-Za-z][A-Za-z0-9.]{0,63}$/.test(code) ? code : scrub(code)}`);
  if (message) parts.push(`"${scrub(message)}"`);
  const server = serverDate ? Date.parse(serverDate) : NaN;
  if (!Number.isNaN(server)) parts.push(`store clock ${Math.round((server - now) / 1000)}s from ours`);
  if (!code && !message) parts.push(body.trim() ? "no S3 <Code> in the body" : "empty body");
  return parts.join(", ");
}

export async function s3Failure(res: Response): Promise<string> {
  const body = await res.text().catch(() => "");
  return s3FailureText(res.status, body, res.headers.get("date"));
}
