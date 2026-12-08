/**
 * A stand-in for the Modal wake endpoint (never a real Modal URL): a Node HTTP server on 127.0.0.1 that
 * records every request. Modes: ok (202), error (500), hang (never answers; the API's 8 s abort fires).
 */
import http from "node:http";
import type { AddressInfo, Socket } from "node:net";

export type WakeRecord = { auth: string | undefined; requestId: string | undefined; body: unknown; at: number };
export type WakeMode = "ok" | "error" | "hang";

export class FakeWake {
  records: WakeRecord[] = [];
  mode: WakeMode = "ok";
  private server: http.Server | null = null;
  private sockets = new Set<Socket>();

  constructor(readonly port: number) {}

  get running(): boolean {
    return this.server !== null;
  }

  async start(): Promise<void> {
    if (this.server) return;
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        let body: unknown = null;
        try {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          body = Buffer.concat(chunks).toString("utf8");
        }
        this.records.push({
          auth: req.headers.authorization,
          requestId: req.headers["x-request-id"] as string | undefined,
          body,
          at: Date.now(),
        });
        if (this.mode === "hang") return; // keep the socket open; close() destroys it
        const status = this.mode === "ok" ? 202 : 500;
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(this.mode === "ok" ? { spawned: true, reason: "ok" } : { error: "boom" }));
      });
    });
    server.on("connection", (s) => {
      this.sockets.add(s);
      s.on("close", () => this.sockets.delete(s));
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.port, "127.0.0.1", () => resolve());
    });
    this.server = server;
  }

  address(): string {
    const a = this.server?.address() as AddressInfo | null;
    return a ? `http://127.0.0.1:${a.port}` : "";
  }

  async close(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (!server) return;
    for (const s of this.sockets) s.destroy();
    this.sockets.clear();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  /** Records whose body names this generation. */
  for(generationId: string): WakeRecord[] {
    return this.records.filter((r) => (r.body as { generationId?: string } | null)?.generationId === generationId);
  }
}
