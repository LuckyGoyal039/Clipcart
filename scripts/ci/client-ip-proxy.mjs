// CI only: a tiny reverse proxy that makes every browser-test request look like it comes from its own client.
//
// Why: the e2e suites run against `next start`, where Better Auth rate-limits sign-up and sign-in per client IP
// (3 per 10 s). On a GitHub runner every request comes from one machine and the tests are fast, so the limit
// trips (429). On the laptop the far-away database spaces sign-ups out, so it rarely does. Each request with no
// `x-forwarded-for` gets a fresh fake 10.x address, the same trick the Google suites use per context
// (e2e/google/on-support.ts randomIp); a header the test set itself is passed on untouched.
//
// Usage: node scripts/ci/client-ip-proxy.mjs <listen port> <target port>
import http from "node:http";

const [listen, target] = process.argv.slice(2).map(Number);
if (!listen || !target) {
  console.error("usage: client-ip-proxy.mjs <listen port> <target port>");
  process.exit(2);
}

const octet = () => 1 + Math.floor(Math.random() * 250);

http
  .createServer((req, res) => {
    // Every header passes through unchanged, Host included (localhost:3000), so the app sees what a browser sends.
    const headers = { ...req.headers };
    if (!headers["x-forwarded-for"]) headers["x-forwarded-for"] = `10.${octet()}.${octet()}.${octet()}`;
    const upstream = http.request(
      { host: "127.0.0.1", port: target, method: req.method, path: req.url, headers },
      (up) => {
        res.writeHead(up.statusCode ?? 502, up.rawHeaders);
        up.pipe(res);
      },
    );
    upstream.on("error", () => {
      if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" });
      res.end("proxy: upstream unavailable");
    });
    req.pipe(upstream);
  })
  .listen(listen, () => console.log(`client-ip proxy :${listen} -> :${target}`));
