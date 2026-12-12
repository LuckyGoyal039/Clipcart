/**
 * Hostile V4 UI round (CI: Chromium; locally also branded Edge): the /videos/talk page, the Make it talk buttons, keyboard only, axe, 390 px and
 * 1280x800, empty/error states, long/odd scripts on the detail page, playback with sound. Jobs are parked at once;
 * only runHv4Worker runs one.
 */
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { addReferencePhoto, postCharacter, userIdByEmail } from "../support/seed";
import { parkJob, seedImage, seedPhoto, vdb, type VidUser } from "../support/videos";
import { cleanupHv4Users, hv4Email, jobFor, newHv4User, runHv4Worker, trackHv4Email } from "./support";

test.afterAll(cleanupHv4Users);
test.use({ launchOptions: { args: ["--autoplay-policy=no-user-gesture-required"] } });

const AXE = path.resolve(__dirname, "../../../../node_modules/.pnpm/axe-core@4.14.1/node_modules/axe-core/axe.min.js");

async function login(page: Page, tag: string): Promise<VidUser> {
  const email = hv4Email(tag);
  trackHv4Email(email);
  const r = await page.request.post("/api/auth/sign-up/email", { data: { email, password: "password123", name: "HV4 UI" } });
  expect(r.status(), await r.text()).toBe(200);
  const charId = await postCharacter(page.request, `HV4 UI ${tag}`);
  const userId = await userIdByEmail(email);
  const photoId = await addReferencePhoto(userId, charId);
  return { email, ctx: page.request, userId, charId, photoId };
}

async function axe(page: Page, label: string) {
  // Tiles fade in (animate-fade-up, staggered). axe measures contrast mid-fade as half-transparent text, so wait
  // until no finite animation is still running before scanning.
  await page.waitForFunction(() =>
    document.getAnimations().every((a) => a.playState !== "running" || a.effect?.getComputedTiming().iterations === Infinity),
  );
  await page.addScriptTag({ path: AXE });
  const res = await page.evaluate(async () => {
    // @ts-expect-error injected
    const r = await window.axe.run(document, { resultTypes: ["violations"] });
    return r.violations.map((v: { id: string; impact: string; nodes: { target: string[]; html: string; failureSummary?: string }[] }) => `${v.id} (${v.impact}) ${v.nodes.map((n) => n.target.join(" ") + " :: " + n.html.slice(0, 160) + " :: " + (n.failureSummary ?? "").slice(0, 200)).slice(0, 3).join(" | ")}`);
  });
  expect(res, `${label}: ${res.join("\n")}`).toEqual([]);
}

async function noHScroll(page: Page, label: string) {
  const o = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
  expect(o.sw, `${label}: horizontal overflow ${o.sw} > ${o.cw}`).toBeLessThanOrEqual(o.cw);
}

test("empty and error states of /videos/talk: no source, a stranger's photo, an unaccepted photo, a bad id", async ({ page, playwright, baseURL }) => {
  const u = await login(page, "states");
  const other = await newHv4User(playwright, baseURL!, "stranger");
  // No source: /videos/talk redirects to Create > Talking, which asks for an image first.
  await page.goto("/videos/talk");
  await expect(page).toHaveURL(/\/create\?tab=talking$/);
  await expect(page.getByTestId("source-picker")).toBeVisible();
  await expect(page.getByTestId("talk-form")).toHaveCount(0);
  await axe(page, "empty");

  await page.goto(`/videos/talk?characterId=${other.charId}&photoId=${other.photoId}`);
  await expect(page.getByTestId("talk-form")).toHaveCount(0);
  await expect(page.getByTestId("talk-notice")).toBeVisible();
  await expect(page.locator("body")).not.toContainText(other.email);

  const pending = await seedPhoto(u, "uploaded");
  await page.goto(`/videos/talk?characterId=${u.charId}&photoId=${pending}`);
  await expect(page.getByTestId("talk-notice")).toContainText(/face check/i);

  await page.goto(`/videos/talk?characterId=${u.charId}&photoId=not-a-uuid`);
  await expect(page.getByTestId("talk-form")).toHaveCount(0);
  await page.goto(`/videos/talk?generationId=<script>alert(1)</script>&imageId=x`);
  await expect(page.getByTestId("talk-form")).toHaveCount(0);
});

test("keyboard only: type, pick Male with arrows, pick Square, submit with Enter; payload exact; axe clean; counter in code points", async ({ page }) => {
  const u = await login(page, "kbd");
  await page.goto(`/videos/talk?characterId=${u.charId}&photoId=${u.photoId}`);
  await expect(page.getByTestId("talk-form")).toBeVisible();
  await axe(page, "form");
  const ta = page.getByTestId("talk-script");
  await ta.focus();
  await page.keyboard.type("Hi \u{1F600} there");
  await expect(page.getByTestId("talk-count")).toHaveText("10 / 2500");
  await page.keyboard.press("Tab");
  // Focus is on the voice radio group (one Tab stop). Arrow to Male.
  const focused = () => page.evaluate(() => (document.activeElement as HTMLInputElement | null)?.value ?? document.activeElement?.tagName);
  expect(await focused()).toBe("en_us_female");
  await page.keyboard.press("ArrowRight");
  expect(await focused()).toBe("en_us_male");
  await page.keyboard.press("Tab");
  // Aspect segmented control: move to Square.
  for (let i = 0; i < 6; i++) {
    const checked = await page.getByTestId("talk-aspect-square").getAttribute("aria-checked").catch(() => null);
    const pressed = await page.getByTestId("talk-aspect-square").getAttribute("data-state").catch(() => null);
    if (checked === "true" || pressed === "on" || pressed === "checked") break;
    await page.keyboard.press("ArrowRight");
  }
  let body: Record<string, unknown> | null = null;
  page.on("request", (r) => {
    if (r.url().endsWith("/api/v1/videos/talking") && r.method() === "POST") body = r.postDataJSON();
  });
  // Tab to submit and press Enter.
  for (let i = 0; i < 6; i++) {
    await page.keyboard.press("Tab");
    if ((await page.evaluate(() => document.activeElement?.getAttribute("data-testid"))) === "talk-submit") break;
  }
  expect(await page.evaluate(() => document.activeElement?.getAttribute("data-testid"))).toBe("talk-submit");
  const [res] = await Promise.all([page.waitForResponse((r) => r.url().endsWith("/api/v1/videos/talking")), page.keyboard.press("Enter")]);
  expect(res.status()).toBe(202);
  const id = (await res.json()).id as string;
  await parkJob(id);
  expect(body).toMatchObject({ script: "Hi \u{1F600} there", voice: "en_us_male", aspect: "square", source: { kind: "character_photo", photoId: u.photoId } });
  await page.waitForURL(`**/videos/${id}`);
  await expect(page.getByText("Making the voice")).toBeVisible();
  await axe(page, "detail queued");
  await page.request.post(`/api/v1/videos/${id}/cancel`);
});

test("form refuses what the API refuses: 2501, Hindi, whitespace, emoji-only, RTL; 2500 ok; no request is sent", async ({ page }) => {
  const u = await login(page, "refuse");
  await page.goto(`/videos/talk?characterId=${u.charId}&photoId=${u.photoId}`);
  let posts = 0;
  page.on("request", (r) => {
    if (r.url().endsWith("/api/v1/videos/talking") && r.method() === "POST") posts++;
  });
  const ta = page.getByTestId("talk-script");
  const btn = page.getByTestId("talk-submit");
  for (const [s, msg] of [
    ["a".repeat(2501), /1-2500/],
    ["नमस्ते", /English only/],
    ["   ", /empty|whitespace/i],
    ["\u{1F600}\u{1F600}", /at least one word/],
    ["مرحبا", /English only/],
    ["abc‮dcba", /direction/],
  ] as const) {
    await ta.fill(s);
    await expect(btn).toBeDisabled();
    await expect(page.getByTestId("talk-form")).toContainText(msg);
    await btn.click({ force: true }).catch(() => {});
    await ta.press("Control+Enter").catch(() => {});
  }
  await ta.fill("a".repeat(2500));
  await expect(page.getByTestId("talk-count")).toHaveText("2500 / 2500");
  await expect(btn).toBeEnabled();
  await page.waitForTimeout(500);
  expect(posts).toBe(0);
  // Enter inside the textarea is a newline, not a submit.
  await ta.fill("Hello");
  await ta.press("Enter");
  await page.waitForTimeout(500);
  expect(posts).toBe(0);
});

test("API error state: caps full -> the alert explains, the button comes back, a retry with the same key does not duplicate", async ({ page }) => {
  const u = await login(page, "err");
  // Fill both active slots with parked animate videos.
  for (let i = 0; i < 2; i++) {
    const r = await page.request.post("/api/v1/videos", { data: { source: { kind: "character_photo", photoId: u.photoId }, prompt: "push in" } });
    expect(r.status()).toBe(202);
    await parkJob((await r.json()).id);
  }
  await page.goto(`/videos/talk?characterId=${u.charId}&photoId=${u.photoId}`);
  await page.getByTestId("talk-script").fill("Hello there friends");
  await page.getByTestId("talk-submit").click();
  await expect(page.getByTestId("talk-error")).toBeVisible();
  await expect(page.getByTestId("talk-error")).toContainText(/2 videos|queued or running/i);
  await expect(page.getByTestId("talk-submit")).toBeEnabled();
  // Free one slot, retry from the same form.
  const [{ id }] = await vdb()<{ id: string }[]>`select id from videos where user_id = ${u.userId} and status = 'queued' limit 1`;
  expect((await page.request.post(`/api/v1/videos/${id}/cancel`)).status()).toBe(200);
  const [res] = await Promise.all([page.waitForResponse((r) => r.url().endsWith("/api/v1/videos/talking")), page.getByTestId("talk-submit").click()]);
  expect(res.status()).toBe(202);
  await parkJob((await res.json()).id);
  await page.waitForURL(/\/videos\/[0-9a-f-]{36}$/);
  const [{ n }] = await vdb()<{ n: number }[]>`select count(*)::int as n from videos where user_id = ${u.userId} and kind = 'talking'`;
  expect(n).toBe(1);
  for (const row of await vdb()<{ id: string }[]>`select id from videos where user_id = ${u.userId} and status = 'queued'`) {
    await page.request.post(`/api/v1/videos/${row.id}/cancel`);
  }
});

test("Make it talk entry points: photo icon button (name, keyboard) and the generation page link open the form with the source", async ({ page }) => {
  const u = await login(page, "entry");
  await page.goto(`/characters/${u.charId}`);
  const btn = page.getByRole("link", { name: "Make this photo talk" });
  await expect(btn).toBeVisible();
  const box = await btn.boundingBox();
  expect(box!.width).toBeGreaterThanOrEqual(24);
  expect(box!.height).toBeGreaterThanOrEqual(24);
  await btn.focus();
  await page.keyboard.press("Enter");
  await page.waitForURL(/\/create\?tab=talking&characterId=.*&photoId=/);
  await expect(page.getByTestId("talk-form")).toBeVisible();
  const { generationId } = await seedImage(u);
  await page.goto(`/generations/${generationId}`);
  await page.getByTestId("talk-image").click();
  await page.waitForURL(/\/create\?tab=talking&generationId=.*&imageId=/);
  await expect(page.getByTestId("talk-form")).toBeVisible();
  await expect(page.getByTestId("talk-source")).toBeVisible();
});

for (const vp of [{ width: 390, height: 844 }, { width: 1280, height: 800 }]) {
  test(`layout ${vp.width}px: form, a 2500-char unbroken script on detail and in the list, an emoji at the breadcrumb cut, failed state`, async ({ page }) => {
    await page.setViewportSize(vp);
    const u = await login(page, `lay${vp.width}`);
    await page.goto(`/videos/talk?characterId=${u.charId}&photoId=${u.photoId}`);
    await expect(page.getByTestId("talk-form")).toBeVisible();
    await noHScroll(page, "form");
    const long = "A" + "a".repeat(2499);
    const r = await page.request.post("/api/v1/videos/talking", { data: { source: { kind: "character_photo", photoId: u.photoId }, script: long, voice: "en_us_female" } });
    expect(r.status()).toBe(202);
    const id = (await r.json()).id as string;
    await parkJob(id);
    await page.goto(`/videos/${id}`);
    await expect(page.getByText("Making the voice")).toBeVisible();
    await noHScroll(page, "detail long script");
    await page.goto("/videos");
    await expect(page.locator(`a[href="/videos/${id}"]`).first()).toBeVisible();
    await noHScroll(page, "list long script");
    await axe(page, `list ${vp.width}`);
    await page.request.post(`/api/v1/videos/${id}/cancel`);

    // Emoji straddling the 48 / 80 code-unit cut of the breadcrumb and h1.
    const emo = "Hello " + "x".repeat(41) + "\u{1F600}\u{1F600} and more words after the cut point here for sure";
    const r2 = await page.request.post("/api/v1/videos/talking", { data: { source: { kind: "character_photo", photoId: u.photoId }, script: emo, voice: "en_us_male" } });
    const id2 = (await r2.json()).id as string;
    await parkJob(id2);
    await page.goto(`/videos/${id2}`);
    const text = await page.locator("main").innerText();
    expect(text).not.toContain("�");
    expect(await page.evaluate(() => /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(document.body.innerText))).toBe(false);
    await page.request.post(`/api/v1/videos/${id2}/cancel`);

    // A failed talking video (NO_SPEECH): alert with message and code, no player.
    const r3 = await page.request.post("/api/v1/videos/talking", { data: { source: { kind: "character_photo", photoId: u.photoId }, script: "½ ¼", voice: "en_us_male" } });
    const id3 = (await r3.json()).id as string;
    await parkJob(id3);
    const j3 = await jobFor(id3);
    await vdb()`update jobs set status = 'failed', finished_at = now(), last_error = 'NO_SPEECH/hv4' where id = ${j3.id}`;
    await vdb()`update videos set status = 'failed', error_code = 'NO_SPEECH', error_message = 'The voice could not read this script. Use words in English.', completed_at = now() where id = ${id3}`;
    await page.goto(`/videos/${id3}`);
    await expect(page.getByText("The voice could not read this script")).toBeVisible();
    await expect(page.locator("video")).toHaveCount(0);
    await noHScroll(page, "failed");
    await axe(page, `failed ${vp.width}`);
  });
}

test("succeeded talking video plays WITH sound in Edge; transcript is the exact script, markup inert; player label is not the script", async ({ page }, testInfo) => {
  // Needs the real worker (a laptop with venv-v4) and an H.264 decoder (branded Edge): never on the CI runners.
  test.skip(process.env.CLIPCART_E2E_WORKER !== "1" || testInfo.project.use.channel !== "msedge", "needs the local worker and Edge");
  const u = await login(page, "play");
  const script = 'Hello <b>there</b> <img src=x onerror="window.__xss=1"> friends';
  const r = await page.request.post("/api/v1/videos/talking", { data: { source: { kind: "character_photo", photoId: u.photoId }, script, voice: "en_us_female", aspect: "portrait" } });
  expect(r.status()).toBe(202);
  const id = (await r.json()).id as string;
  await parkJob(id);
  const run = await runHv4Worker((await jobFor(id)).id);
  expect(run.code, run.tail).toBe(0);
  await page.goto(`/videos/${id}`);
  const video = page.locator("video");
  await expect(video).toBeVisible({ timeout: 30_000 });
  expect(await video.evaluate((v: HTMLVideoElement) => v.muted)).toBe(false);
  expect(await video.evaluate((v: HTMLVideoElement) => v.autoplay)).toBe(false);
  const name = await video.evaluate((v) => v.getAttribute("aria-label") ?? "");
  expect(name).not.toContain("onerror");
  await expect(page.locator("main")).toContainText(script);
  expect(await page.evaluate(() => (window as unknown as { __xss?: number }).__xss)).toBeUndefined();
  await video.evaluate((v: HTMLVideoElement) => v.play());
  await page.waitForFunction(() => {
    const v = document.querySelector("video") as HTMLVideoElement & { webkitAudioDecodedByteCount?: number };
    return v.currentTime > 1 && (v.webkitAudioDecodedByteCount ?? 0) > 0;
  }, undefined, { timeout: 30_000 });
  const d = await video.evaluate((v: HTMLVideoElement) => v.duration);
  const api = await (await page.request.get(`/api/v1/videos/${id}`)).json();
  expect(Math.abs(d * 1000 - api.talking.audioDurationMs)).toBeLessThanOrEqual(150);
  await axe(page, "played");
});
