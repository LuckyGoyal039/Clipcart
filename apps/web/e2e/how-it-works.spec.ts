import { expect, test, type Locator } from "@playwright/test";
import { isDark, noHorizontalScroll } from "./leaderboard/shots";
import { deleteTestUsers, testEmail } from "./support/cleanup";
import { signUp } from "./support/flow";

// The public system design page (/how-it-works, for recruiters) and the landing page that links to it. No worker needed.

const email = testEmail("how-");

test.afterAll(async () => {
  await deleteTestUsers([email]);
});

const SECTIONS = [
  "The numbers",
  "Where a request goes",
  "What each feature uses",
  "Engineering decisions",
  "Keeping jobs correct and cheap",
  "How we prove the face stays the same",
  "How a change ships",
  "Stack",
  "Get in touch",
];

const STEPS = ["Browser", "Next.js on Vercel", "Postgres jobs queue (Neon)", "Modal workers", "Object storage (Backblaze B2, S3-compatible)"];

const tops = (items: Locator) => items.evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().top)));

test("/how-it-works: every section renders signed out, with the repo's numbers and working links", async ({ page }) => {
  const res = await page.goto("/how-it-works");
  expect(res?.status()).toBe(200);
  await expect(page).toHaveURL(/\/how-it-works$/);
  await expect(page.getByRole("heading", { level: 1, name: "How ClipCart is built" })).toBeVisible();
  await expect(page.getByTestId("how-author")).toContainText("Lucky Goyal");
  for (const where of ["top", "end"]) await expect(page.getByTestId(`how-email-${where}`)).toHaveAttribute("href", "mailto:luckygoyalconnect@gmail.com");
  await expect(page.getByTestId("how-repo-link-top")).toHaveAttribute("href", "https://github.com/LuckyGoyal039/Clipcart");
  // .first(): the features table also sits in a scroll region named by its caption.
  for (const name of SECTIONS) await expect(page.getByRole("region", { name }).first(), name).toBeVisible();

  const face = page.getByTestId("how-number-face-match");
  await expect(face).toContainText("95.3%");
  await expect(face).toContainText("1.6%");
  await expect(page.getByTestId("how-number-image")).toContainText("$0.038");
  await expect(page.getByTestId("how-number-video")).toContainText("$0.041");

  const table = page.getByRole("table", { name: "What each feature uses" });
  await expect(table).toBeVisible();
  await expect(table.locator("tbody tr")).toHaveCount(5);
  for (const model of ["InstantID", "ArcFace", "LTX-Video", "Kokoro-82M", "Ditto", "InsightFace", "LoRA"]) await expect(table).toContainText(model);

  await expect(page.getByRole("region", { name: "How we prove the face stays the same" }).getByRole("listitem")).toHaveCount(5);
  await expect(page.getByRole("region", { name: "Engineering decisions" })).toContainText("SKIP LOCKED");

  await expect(page.getByTestId("how-try-link")).toHaveCount(0);
  const repo = page.getByTestId("how-repo-link-end");
  await expect(repo).toHaveAttribute("href", "https://github.com/LuckyGoyal039/Clipcart");
  await expect(repo).toHaveAttribute("target", "_blank");

  const results = page.getByTestId("how-results-link");
  await expect(results).toHaveText("See the full face-lock test results");
  await results.click();
  await expect(page).toHaveURL(/\/leaderboard$/);
  await expect(page.getByRole("heading", { level: 1, name: "Face-lock test results" })).toBeVisible();
});

test("architecture diagram: named steps in order, HTML only, a row on desktop and a stack on a phone", async ({ page }) => {
  await page.goto("/how-it-works");
  const diagram = page.getByTestId("how-diagram");
  const steps = diagram.getByRole("list", { name: "How a request flows through ClipCart" }).getByRole("listitem");
  await expect(steps).toHaveCount(STEPS.length);
  for (const [i, name] of STEPS.entries()) await expect(steps.nth(i)).toHaveAccessibleName(name);
  await expect(diagram).toContainText("Back to the browser");
  await expect(diagram.locator("img, canvas")).toHaveCount(0);
  expect(new Set(await tops(steps)).size, "one row at 1440 px").toBe(1);

  await page.setViewportSize({ width: 375, height: 812 });
  await expect(steps.first()).toBeVisible();
  const stacked = await tops(steps);
  for (let i = 1; i < stacked.length; i++) expect(stacked[i], `step ${i + 1} under step ${i}`).toBeGreaterThan(stacked[i - 1]);
  // Phones get one card per feature instead of the table.
  await expect(page.getByRole("list", { name: "What each feature uses" }).getByRole("listitem")).toHaveCount(5);
  expect(await noHorizontalScroll(page)).toBe(true);
});

test("/how-it-works: light by default, readable in dark", async ({ page }) => {
  await page.goto("/how-it-works");
  expect(await isDark(page)).toBe(false);
  await page.getByTestId("theme-toggle").click();
  expect(await isDark(page)).toBe(true);
  await expect(page.getByRole("region", { name: "Where a request goes" })).toBeVisible();
});

test("landing (signed out): Start creating, System design in the header and hero, no demo section while the URL is empty", async ({ page }) => {
  await page.goto("/");
  const start = page.getByTestId("landing-start");
  await expect(start).toHaveText("Start creating");
  await expect(start).toHaveAttribute("href", "/sign-up");
  await expect(page.getByRole("link", { name: "Open studio" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: /methods compare/ })).toHaveCount(0);
  await expect(page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "System design" })).toHaveAttribute("href", "/how-it-works");
  await expect(page.getByTestId("landing-demo")).toHaveCount(0);
  await page.getByTestId("landing-how-link").click();
  await expect(page).toHaveURL(/\/how-it-works$/);
});

test("landing (signed in): opening / goes to /home", async ({ page }) => {
  await signUp(page, email);
  await page.goto("/");
  await expect(page).toHaveURL(/\/home$/);
});
