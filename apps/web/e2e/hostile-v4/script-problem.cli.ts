/**
 * Hostile V4 helper: runs the REAL web scriptProblem over a JSON array of strings.
 * Usage (cwd apps/web): npx tsx e2e/hostile-v4/script-problem.cli.ts <in.json> <out.json>
 */
import fs from "node:fs";
import { scriptProblem } from "@/lib/talking-schemas";

const [, , inPath, outPath] = process.argv;
const cases = JSON.parse(fs.readFileSync(inPath, "utf8")) as unknown[];
fs.writeFileSync(outPath, JSON.stringify(cases.map((c) => scriptProblem(c))));
