import { expect, test } from "@playwright/test";
import { isDark, noHorizontalScroll } from "./leaderboard/shots";
import { deleteTestUsers, testEmail } from "./support/cleanup";
import { signUp } from "./support/flow";

// The public system design page (/how-it-works, for recruiters) and the landing page that links to it. No worker needed.

const email = testEmail("how-");

test.afterAll(async () => {
  await deleteTestUsers([email]);
});

const SECTIONS = ["What it's built with", "Inputs in, media out", "How one request flows", "What each part does", "Real runs, real numbers", "I'm looking for a software engineering role"];

test("/how-it-works: every section renders signed out, with the repo's numbers and working links", async ({ page }) => {
  const res = await page.goto("/how-it-works");
  expect(res?.status()).toBe(200);
  await expect(page).toHaveURL(/\/how-it-works$/);
  await expect(page.getByRole("heading", { level: 1, name: "How to build your own ClipCart" })).toBeVisible();
  await expect(page.getByTestId("how-author")).toContainText("Lucky Goyal");
  for (const where of ["top", "end"]) await expect(page.getByTestId(`how-email-${where}`)).toHaveAttribute("href", "mailto:luckygoyalconnect@gmail.com");
  await expect(page.getByTestId("how-repo-link-top")).toHaveAttribute("href", "https://github.com/LuckyGoyal039/Clipcart");
  for (const name of SECTIONS) await expect(page.getByRole("region", { name }).first(), name).toBeVisible();

  await expect(page.getByTestId("how-number-face-match")).toContainText("95.3%");
  await expect(page.getByTestId("how-number-image")).toContainText("82 s");
  await expect(page.getByTestId("how-number-video")).toContainText("90 s");
  await expect(page.getByTestId("how-number-total")).toContainText("$0.16");
  await expect(page.getByTestId("how-try-link")).toHaveAttribute("href", "/");

  const stack = page.getByRole("region", { name: "What it's built with" });
  for (const tech of ["Next.js 16", "React Query", "PyTorch", "Drizzle ORM", "Backblaze B2", "Playwright"]) await expect(stack).toContainText(tech);

  const table = page.getByRole("table", { name: "Inputs in, media out" });
  await expect(table).toBeVisible();
  await expect(table.locator("tbody tr")).toHaveCount(9);
  await expect(table).toContainText("Not built");

  // Bars: the breakdown shows on hover, and every number is also in a table.
  const image = page.getByTestId("how-bar-time-image");
  await expect(image).toHaveAccessibleName(/One image: 82 s\./);
  await image.hover();
  await expect(page.getByRole("tooltip").first()).toContainText("29 s model load");
  const chart = page.getByTestId("how-chart-cost");
  await chart.getByText("Show as a table").click();
  await expect(chart.getByRole("table", { name: "Cost per job" }).locator("tbody tr")).toHaveCount(4);
  await expect(page.getByTestId("how-total-cost")).toContainText("$0.16");

  await page.getByTestId("how-email-end").scrollIntoViewIfNeeded();
  const repo = page.getByTestId("how-repo-link-end");
  await expect(repo).toHaveAttribute("href", "https://github.com/LuckyGoyal039/Clipcart");
  await expect(repo).toHaveAttribute("target", "_blank");

  const results = page.getByTestId("how-results-link");
  await expect(results).toHaveText("See the full face-lock test results");
  await results.click();
  await expect(page).toHaveURL(/\/leaderboard$/);
  await expect(page.getByRole("heading", { level: 1, name: "Face-lock test results" })).toBeVisible();
});

test("architecture: a numbered SVG flow diagram with the same 8 steps as text; the page never scrolls sideways on a phone", async ({ page }) => {
  await page.goto("/how-it-works");
  const diagram = page.getByTestId("how-diagram");
  await expect(diagram.getByRole("img", { name: "ClipCart architecture" })).toBeVisible();
  await expect(diagram.locator("img, canvas")).toHaveCount(0);
  for (const label of ["insert job", "claim job", "save image / video"]) await expect(diagram).toContainText(label);
  const steps = page.getByRole("list", { name: "How one request flows through ClipCart" }).getByRole("listitem");
  await expect(steps).toHaveCount(8);
  await expect(steps.nth(4)).toContainText("SKIP LOCKED");

  await page.setViewportSize({ width: 375, height: 812 });
  await expect(steps.first()).toBeVisible();
  // Phones get one card per row instead of the table.
  await expect(page.getByRole("list", { name: "Inputs in, media out" }).getByRole("listitem")).toHaveCount(9);
  expect(await noHorizontalScroll(page)).toBe(true);
});

test("/how-it-works: light by default, readable in dark", async ({ page }) => {
  await page.goto("/how-it-works");
  expect(await isDark(page)).toBe(false);
  await page.getByTestId("theme-toggle").click();
  expect(await isDark(page)).toBe(true);
  await expect(page.getByRole("region", { name: "How one request flows" })).toBeVisible();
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
