/**
 * Live page /leaderboard (no login). References: FINAL-PLAN §6 (page: unknown id -> notFound, R10),
 * R9, §1.4 ("never shows CIs from fewer than 3 subjects"), §7 page spec (no X-Amz in the HTML, no
 * horizontal scroll at 375 px, unknown or unpublished run gives 404); schema.ts / format.ts comments
 * ("NaN / Infinity never reach the page", "never prints NaN").
 */
import { expect, test, type Page } from "@playwright/test";
import { FORBIDDEN, RAW_XSS, state } from "./h1-seed";

async function html(page: Page, url: string) {
  const res = await page.request.get(url);
  return { status: res.status(), text: await res.text() };
}

function trackXss(page: Page) {
  const dialogs: string[] = [];
  page.on("dialog", async (d) => {
    dialogs.push(d.message());
    await d.dismiss();
  });
  return dialogs;
}

test("the hostile run renders; its HTML (incl. the RSC payload) holds no private code, link, DB column or unknown key", async ({ page }) => {
  const s = state();
  const { status, text } = await html(page, `/leaderboard?run=${s.ids.good}`);
  expect(status).toBe(200);
  for (const m of FORBIDDEN) expect(text, m).not.toContain(m);
  for (const k of ["privateSubjects", "storageKey", "signedUrl", "localReportPath", "perSubject", "rawScores", "privateSubjectCodes", "localDir"]) expect(text, k).not.toContain(k);
});

test("XSS payloads in public strings are escaped in the HTML and never execute after hydration", async ({ page }) => {
  const s = state();
  const { text } = await html(page, `/leaderboard?run=${s.ids.good}`);
  for (const frag of RAW_XSS) expect(text, frag).not.toContain(frag);
  const dialogs = trackXss(page);
  await page.goto(`/leaderboard?run=${s.ids.good}`);
  await expect(page.getByTestId("leaderboard")).toBeVisible();
  // exercise the client components (sort + metric switch) so hydrated code paths render the strings too
  await page.getByRole("radio", { name: "ArcFace" }).click().catch(() => {});
  await page.getByRole("radio", { name: "CLIP" }).click().catch(() => {});
  await page.evaluate(async () => {
    for (let y = 0; y < document.body.scrollHeight; y += 500) {
      window.scrollTo(0, y);
      await new Promise((r) => setTimeout(r, 20));
    }
  });
  await page.waitForTimeout(500);
  expect(await page.evaluate(() => (window as unknown as { __lbh1xss?: number }).__lbh1xss)).toBeUndefined();
  expect(dialogs).toEqual([]);
  expect(await page.locator("iframe").count()).toBe(0);
  expect(await page.locator("img[src='x']").count()).toBe(0);
});

test("every rendered sample image is a /bench/<slug>/*.webp thumbnail of a public subject", async ({ page }) => {
  const s = state();
  await page.goto(`/leaderboard?run=${s.ids.good}`);
  const srcs = await page.locator("img").evaluateAll((els) => els.map((e) => e.getAttribute("src") ?? ""));
  const samples = srcs.filter((x) => x.includes("bench") || /^(https?:|\/\/|data:|javascript:|s3:)/i.test(x));
  expect(samples.length).toBeGreaterThan(0);
  for (const src of samples) {
    expect(src).toMatch(/^\/bench\/[a-z0-9][a-z0-9-]{2,62}\/[A-Za-z0-9][A-Za-z0-9._-]{0,150}\.webp$/);
    expect(src).not.toMatch(/S101|S90|\.\./);
  }
  const alts = await page.getByTestId("sample-img").evaluateAll((els) => els.map((e) => e.getAttribute("alt") ?? ""));
  for (const a of alts) expect(a).not.toMatch(/S101|S90/);
  // no anchor to anything outside the site, no javascript: href
  const hrefs = await page.locator("a[href]").evaluateAll((els) => els.map((e) => e.getAttribute("href") ?? ""));
  for (const h of hrefs) expect(h).not.toMatch(/^(javascript:|data:|https?:\/\/(?!localhost))/i);
});

for (const k of ["unpub", "smoke", "dirty", "running", "localvar", "novariant", "modemismatch", "htmlmethod", "infinity"]) {
  test(`?run= of non-public run '${k}' is a 404 page that leaks nothing`, async ({ page }) => {
    const s = state();
    const { status, text } = await html(page, `/leaderboard?run=${s.ids[k]}`);
    expect(status).toBe(404);
    for (const m of FORBIDDEN) expect(text, m).not.toContain(m);
    expect(text).not.toContain(s.names[k]);
  });
}

test("hostile ?run= values are 404, never a crash or a reflected string", async ({ page }) => {
  for (const q of ["javascript:alert(1)", "%3Cscript%3Ealert(1)%3C%2Fscript%3E", "..%2F..%2Fetc%2Fpasswd", "1'%20or%20'1'='1", "00000000-0000-4000-8000-0000000000ff"]) {
    const { status, text } = await html(page, `/leaderboard?run=${q}`);
    expect(status, q).toBe(404);
    expect(text).not.toContain("<script>alert(1)</script>");
  }
  const multi = await html(page, `/leaderboard?run=${state().ids.good}&run=${state().ids.unpub}`);
  expect(multi.status).toBe(404);
  expect(multi.text).not.toContain("LBH1-UNPUB");
});

test("the default /leaderboard (latest) never shows a refused run, even future-dated ones", async ({ page }) => {
  const s = state();
  const { status, text } = await html(page, "/leaderboard");
  expect(status).toBe(200);
  for (const m of ["LBH1-UNPUB", "LBH1-SMOKE", "LBH1-DIRTY", "LBH1-RUNNING", "LBH1-LOCALVAR", "S101", "X-Amz"]) expect(text, m).not.toContain(m);
  for (const k of ["unpub", "smoke", "dirty", "running", "localvar"]) expect(text, k).not.toContain(s.names[k]);
});

test("two subjects: the page shows the 'too few subjects' notice and no interval anywhere", async ({ page }) => {
  const s = state();
  await page.goto(`/leaderboard?run=${s.ids.twosubj}`);
  await expect(page.getByTestId("notice-too-few-subjects")).toBeVisible();
  const body = await page.locator("main").innerText();
  for (const t of ["43–88%", "0.43–0.88", "+43 to +88", "43 to 88"]) expect(body, t).not.toContain(t);
  const { text } = await html(page, `/leaderboard?run=${s.ids.twosubj}`);
  expect(text).not.toContain("0.4321");
});

test("a consented pool of 2 subjects: no interval of that pool anywhere in the page payload", async ({ page }) => {
  const s = state();
  const { status, text } = await html(page, `/leaderboard?run=${s.ids.poolsmall}`);
  expect(status).toBe(200);
  expect(text).not.toContain("0.4321");
});

test("out-of-range numbers refuse the run: the page is a 404 with no NaN or Infinity", async ({ page }) => {
  const s = state();
  const res = await page.goto(`/leaderboard?run=${s.ids.bignum}`);
  expect(res?.status()).toBe(404);
  expect(await page.locator("body").innerText()).not.toMatch(/NaN|Infinity/);
});

test("money that is not a decimal never prints NaN on the page", async ({ page }) => {
  const s = state();
  const res = await page.goto(`/leaderboard?run=${s.ids.money}`);
  if (res?.status() === 404) return;
  await expect(page.getByTestId("leaderboard")).toBeVisible();
  expect(await page.locator("body").innerText()).not.toMatch(/NaN|\$-|Infinity/);
});

test("very long strings: the page renders and does not scroll sideways at 375 px", async ({ page }) => {
  const s = state();
  await page.setViewportSize({ width: 375, height: 800 });
  const res = await page.goto(`/leaderboard?run=${s.ids.longstr}`);
  expect(res?.status()).toBe(200);
  await expect(page.getByTestId("leaderboard")).toBeVisible();
  const offenders = await page.evaluate(() => {
    if (document.documentElement.scrollWidth <= window.innerWidth) return true;
    // the outermost offenders: overflowing elements whose parent still fits
    const over = (el: Element | null) => !!el && el.getBoundingClientRect().right > window.innerWidth + 1;
    return Array.from(document.querySelectorAll<HTMLElement>("body *"))
      .filter((el) => over(el) && !over(el.parentElement))
      .slice(0, 6)
      .map((el) => `${el.tagName.toLowerCase()}#${el.closest("[data-testid]")?.getAttribute("data-testid") ?? "-"}[${(el.textContent ?? "").slice(0, 24)}] right=${Math.round(el.getBoundingClientRect().right)}`)
      .join(" | ");
  });
  expect(offenders).toBe(true);
});

test("the hostile run does not scroll sideways at 375 px either", async ({ page }) => {
  const s = state();
  await page.setViewportSize({ width: 375, height: 800 });
  await page.goto(`/leaderboard?run=${s.ids.good}`);
  await expect(page.getByTestId("leaderboard")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test("no login needed and no session cookie is set for a public visitor", async ({ browser }) => {
  const s = state();
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const res = await page.goto(`/leaderboard?run=${s.ids.good}`);
  expect(res?.status()).toBe(200);
  expect(page.url()).toContain("/leaderboard");
  expect((await ctx.cookies()).filter((c) => /session|auth/i.test(c.name))).toEqual([]);
  await ctx.close();
});
