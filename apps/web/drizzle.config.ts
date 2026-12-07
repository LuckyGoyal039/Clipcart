import { defineConfig } from "drizzle-kit";
import { loadEnvFile } from "./src/server/load-env";

loadEnvFile();
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not set (CLIPCART_ENV_FILE or .env.local)");

export default defineConfig({
  dialect: "postgresql",
  schema: "./src/db/schema.ts",
  out: "./src/db/migrations",
  dbCredentials: { url: process.env.DATABASE_URL },
  strict: true,
  verbose: true,
});
