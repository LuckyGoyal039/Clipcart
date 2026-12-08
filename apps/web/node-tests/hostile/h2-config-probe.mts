/**
 * Child-process probe for h2-build-gate.test.mts: imports the real next.config.ts and calls its default export
 * with the phase in argv[2]. Prints one JSON line: {ok:true,distDir} or {ok:false,message}.
 * Runs in a fresh process each time because env() and loadEnvFile() cache.
 */
type ConfigFn = (phase: string) => { distDir?: string };

const mod = (await import("../../next.config")) as unknown as { default: ConfigFn | { default: ConfigFn } };
// next.config.ts is CommonJS-shaped under tsx (no "type": "module"), so the default may be nested.
const config: ConfigFn = typeof mod.default === "function" ? mod.default : mod.default.default;

const phase = process.argv[2];
try {
  const c = config(phase);
  console.log(JSON.stringify({ ok: true, distDir: c.distDir ?? null }));
} catch (e) {
  console.log(JSON.stringify({ ok: false, message: e instanceof Error ? e.message : String(e) }));
}
