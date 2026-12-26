/**
 * Hostile V3 UI (Chromium, 1280x800 unless set; phone 390x844): an engine that lacks capabilities (mocked
 * /api/v1/videos/capabilities - no heartbeat rows are ever written), capabilities changing mid-form (422 -> one
 * reload, the typed prompt survives), slow and failing capability loads, keyboard use of the preset picker, reduced
 * motion for the previews, the end-frame picker, double submit, axe in both themes, and the phone layout.
 *
 * POSTs that would make a row with a value the test is checking are answered by a route mock (no row is made);
 * real POSTs are cancelled through the API right after.
 */
import { expect, test, type Locator, type Page, type Request } from "@playwright/test";
import { fmtAxe, noHorizontalScroll, seriousAxe, setTheme } from "../leaderboard-hardening/ui/h3-helpers";
import {
  ALL_CAMERAS,
  FULL_CAPS,
  LEGACY_CAMERAS,
  LEGACY_CAPS,
  cancel,
  cleanupUsers,
  hdb,
  mockCaps,
  newUser,
  parkJob,
  seedImage,
  seedPhotoStatus,
  seedVideo,
  signIn,
  tile,
  tiles,
  type Caps,
  type HUser,
} from "./hv3";
import { addReferencePhoto } from "../support/seed";

test.describe.configure({ mode: "default" }); // one failure must not skip the rest
test.afterAll(cleanupUsers);

let u: HUser;
let img: { generationId: string; imageId: string };
let photo2: string;

test.beforeAll(async ({ playwright, baseURL }) => {
  test.setTimeout(240_000);
  u = await newUser(playwright, baseURL!, "ui");
  img = await seedImage(u, { prompt: "hv3 end candidate" });
  photo2 = await addReferencePhoto(u.userId, u.charId);
  await seedPhotoStatus(u, "rejected");
  await seedPhotoStatus(u, "pending_upload");
});

const formUrl = () => `/videos/new?characterId=${u.charId}&photoId=${u.photoId}`;

async function openForm(page: Page, caps?: Caps | (() => Caps | "fail"), o: { delayMs?: () => number } = {}) {
  await signIn(page.context(), u);
  const state = caps ? await mockCaps(page, typeof caps === "function" ? caps : () => caps, o) : { calls: 0 };
  await page.goto(formUrl());
  await expect(page.getByTestId("animate-form")).toBeVisible();
  await expect(tiles(page)).toHaveCount(18);
  return state;
}

/** Answer POST /api/v1/videos with `status` + body and record what the form sent (no row is created). */
async function mockPost(page: Page, status: number, body: unknown) {
  const sent: Record<string, unknown>[] = [];
  await page.route("**/api/v1/videos", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    sent.push(route.request().postDataJSON());
    await route.fulfill({ status, contentType: "application/problem+json", body: JSON.stringify(body) });
  });
  return sent;
}

const PROBLEM_422_CAMERA = {
  type: "about:blank", title: "Request validation failed", status: 422, code: "VALIDATION_FAILED", detail: "1 field is invalid.",
  errors: [{ path: "camera", message: "Not supported by the current video engine" }],
};

const checkedCamera = (page: Page) => page.getByTestId("animate-motion").locator('[aria-checked="true"]').getAttribute("data-camera");
const activeCamera = (page: Page) => page.evaluate(() => document.activeElement?.getAttribute("data-camera") ?? document.activeElement?.tagName ?? null);

// ------------------------------------------------------------------------------------- engine lacks capabilities
test("legacy engine: end frame hidden, 13 cameras greyed with a visible hint, intensity off, unsupported duration/aspect off", async ({ page }) => {
  await openForm(page, { ...LEGACY_CAPS, durations: [3, 5], aspects: ["source", "landscape", "square"] });
  await expect(page.getByTestId("animate-end-field")).toHaveCount(0);
  await expect(page.getByTestId("animate-end-choose")).toHaveCount(0);
  for (const c of ALL_CAMERAS) {
    if ((LEGACY_CAMERAS as readonly string[]).includes(c)) await expect(tile(page, c)).toBeEnabled();
    else {
      await expect(tile(page, c), c).toBeDisabled();
      await expect(tile(page, c)).toHaveAttribute("title", /not available/i);
    }
  }
  await expect(page.getByTestId("animate-camera-hint")).toContainText(/greyed-out/i);
  await expect(page.getByTestId("animate-intensity")).toBeDisabled();
  await expect(page.getByText("The current video engine ignores intensity.")).toBeVisible();
  await expect(page.getByTestId("animate-duration-4")).toBeDisabled();
  await expect(page.getByTestId("animate-aspect-portrait")).toBeDisabled();
  // a disabled tile cannot be picked by a (forced) click
  await tile(page, "dolly_in").click({ force: true });
  expect(await checkedCamera(page)).toBe("auto");
});

test("legacy engine: the payload never carries an option the engine lacks (camera, end frame, duration, aspect)", async ({ page }) => {
  await openForm(page, { ...LEGACY_CAPS, durations: [3, 5], aspects: ["source", "landscape", "square"] });
  const sent = await mockPost(page, 422, PROBLEM_422_CAMERA);
  await page.getByTestId("animate-submit").click();
  await expect.poll(() => sent.length).toBe(1);
  const body = sent[0];
  expect(LEGACY_CAMERAS as readonly string[]).toContain(body.camera);
  expect(body).not.toHaveProperty("endFrame");
  expect([3, 5], `the form sent durationS ${body.durationS}, which the engine's capabilities do not list`).toContain(body.durationS);
  expect(["source", "landscape", "square"]).toContain(body.aspect);
});

test("legacy engine: arrows, Home and End skip the greyed cameras and wrap", async ({ page }) => {
  await openForm(page, LEGACY_CAPS);
  await tile(page, "auto").focus();
  await page.keyboard.press("End");
  expect(await checkedCamera(page)).toBe("pan_right");
  expect(await activeCamera(page)).toBe("pan_right");
  await page.keyboard.press("ArrowRight");
  expect(await checkedCamera(page)).toBe("auto");
  await page.keyboard.press("ArrowLeft");
  expect(await checkedCamera(page)).toBe("pan_right");
  await page.keyboard.press("Home");
  expect(await checkedCamera(page)).toBe("auto");
});

// ---------------------------------------------------------------------------- capabilities change mid-form
test("caps lost after load: a 422 reloads them once, greys out what was lost, keeps the typed prompt", async ({ page }) => {
  let caps: Caps = FULL_CAPS;
  let delay = 0;
  const state = await openForm(page, () => caps, { delayMs: () => delay });
  const prompt = page.getByTestId("animate-prompt");
  await prompt.fill("my typed prompt XYZ");
  await tile(page, "dolly_in").click();
  await page.getByTestId("animate-end-choose").click();
  await page.getByTestId("end-picker-tab-generated").click();
  await page.locator(`[data-testid="end-picker-item"][data-id="${img.imageId}"]`).click();
  await expect(page.getByTestId("animate-end-thumb")).toBeVisible();
  expect(state.calls).toBe(1);

  caps = LEGACY_CAPS;
  delay = 2500;
  const sent = await mockPost(page, 422, PROBLEM_422_CAMERA);
  await page.getByTestId("animate-submit").click();
  await expect(page.getByTestId("animate-error")).toContainText(/camera/i);
  // keep typing while the capabilities reload
  await prompt.press("End");
  await prompt.pressSequentially(" more");
  await expect.poll(() => state.calls).toBe(2);
  await expect(tile(page, "dolly_in")).toBeDisabled();
  await expect(prompt).toHaveValue("my typed prompt XYZ more");
  expect(await checkedCamera(page)).toBe("auto");
  await expect(page.getByTestId("animate-end-field")).toHaveCount(0);
  expect(sent[0].camera).toBe("dolly_in");

  // a second refusal does not reload again (once per form)
  delay = 0;
  await page.getByTestId("animate-submit").click();
  await expect.poll(() => sent.length).toBe(2);
  await page.waitForTimeout(1000);
  expect(state.calls).toBe(2);
  expect(sent[1].camera).toBe("auto");
  expect(sent[1]).not.toHaveProperty("endFrame");
  await expect(prompt).toHaveValue("my typed prompt XYZ more");
});

test("slow capabilities: a skeleton, then the form with its defaults; a failing load falls back to the full set", async ({ page }) => {
  await signIn(page.context(), u);
  await mockCaps(page, () => FULL_CAPS, { delayMs: () => 3000 });
  await page.goto(formUrl());
  await expect(page.getByTestId("animate-loading")).toBeVisible();
  await expect(page.getByTestId("animate-form")).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId("animate-prompt")).not.toHaveValue("");

  await page.unroute("**/api/v1/videos/capabilities");
  await mockCaps(page, () => "fail");
  await page.reload();
  await expect(page.getByTestId("animate-form")).toBeVisible();
  for (const c of ALL_CAMERAS) await expect(tile(page, c)).toBeEnabled();
  await expect(page.getByTestId("animate-end-choose")).toBeVisible();
});

test("caps with an empty camera list still offer auto", async ({ page }) => {
  await openForm(page, { ...FULL_CAPS, cameras: [], endFrame: false });
  await expect(tile(page, "auto")).toBeEnabled();
  expect(await checkedCamera(page)).toBe("auto");
});

// --------------------------------------------------------------------------------------------- keyboard
test("keyboard: one tab stop, arrows/Home/End move and wrap, Tab leaves, Shift+Tab returns to the checked tile", async ({ page }) => {
  await openForm(page, FULL_CAPS);
  expect(await page.getByTestId("animate-motion").locator('[tabindex="0"]').count()).toBe(1);
  await page.getByTestId("animate-prompt").focus();
  await page.keyboard.press("Tab");
  expect(await activeCamera(page)).toBe("auto");
  await page.keyboard.press("ArrowRight");
  expect([await checkedCamera(page), await activeCamera(page)]).toEqual(["zoom_in", "zoom_in"]);
  await page.keyboard.press("ArrowDown");
  expect(await checkedCamera(page)).toBe("zoom_out");
  await page.keyboard.press("End");
  expect(await checkedCamera(page)).toBe("handheld");
  await page.keyboard.press("ArrowRight");
  expect(await checkedCamera(page)).toBe("auto");
  await page.keyboard.press("ArrowLeft");
  expect(await checkedCamera(page)).toBe("handheld");
  await page.keyboard.press("Home");
  expect(await checkedCamera(page)).toBe("auto");
  // Space / Enter on a focused tile do not deselect
  await page.keyboard.press(" ");
  expect(await checkedCamera(page)).toBe("auto");
  await page.keyboard.press("Enter");
  expect(await checkedCamera(page)).toBe("auto");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Tab");
  expect(await activeCamera(page)).not.toMatch(/^(auto|zoom_in|zoom_out)$/);
  const intoSlider = await page.evaluate(() => document.activeElement?.getAttribute("data-testid"));
  expect(intoSlider).toBe("animate-intensity");
  await page.keyboard.press("Shift+Tab");
  expect(await activeCamera(page)).toBe("zoom_in");
  // the focus ring is visible on the focused tile
  const outline = await page.evaluate(() => getComputedStyle(document.activeElement!).outlineStyle);
  expect(outline).not.toBe("none");
});

test("keyboard: the slider moves in steps of 5 with a readable value; static disables it", async ({ page }) => {
  await openForm(page, FULL_CAPS);
  const s = page.getByTestId("animate-intensity");
  await s.focus();
  await page.keyboard.press("ArrowRight");
  await expect(s).toHaveAttribute("aria-valuetext", "55 · Medium");
  await page.keyboard.press("End");
  await expect(s).toHaveAttribute("aria-valuetext", "100 · Strong");
  await page.keyboard.press("Home");
  await expect(s).toHaveAttribute("aria-valuetext", "0 · Subtle");
  await tile(page, "static").click();
  await expect(s).toBeDisabled();
  await expect(page.getByText("Static has no camera move.")).toBeVisible();
});

// --------------------------------------------------------------------------------------------- previews
test("previews: only the checked, hovered or focused tile animates; --k follows the intensity", async ({ page }) => {
  await openForm(page, FULL_CAPS);
  const play = (cam: string) =>
    tile(page, cam).locator(".cc-cam-preview").evaluate((el) => el.getAnimations().map((a) => a.playState).join(",") || "none");
  expect(await play("auto")).toBe("running");
  expect(await play("orbit_left")).toBe("paused");
  await tile(page, "orbit_left").hover();
  expect(await play("orbit_left")).toBe("running");
  await page.mouse.move(0, 0);
  const s = page.getByTestId("animate-intensity");
  await s.focus();
  for (let i = 0; i < 4; i++) await page.keyboard.press("ArrowRight");
  const k = await tile(page, "auto").evaluate((el) => getComputedStyle(el).getPropertyValue("--k").trim());
  expect(Number(k)).toBeCloseTo(1.4, 5);
  const running = await page.evaluate(() => [...document.querySelectorAll(".cc-cam-preview")].filter((el) => el.getAnimations().some((a) => a.playState === "running")).length);
  expect(running).toBeLessThanOrEqual(3);
});

test.describe("reduced motion", () => {
  test.use({ reducedMotion: "reduce" });
  test("no preview animates: checked, hovered or focused", async ({ page }) => {
    await openForm(page, FULL_CAPS);
    const count = () => page.evaluate(() => [...document.querySelectorAll(".cc-cam-preview")].reduce((n, el) => n + el.getAnimations().length, 0));
    expect(await count()).toBe(0);
    await tile(page, "whip_pan").hover();
    expect(await count()).toBe(0);
    await tile(page, "auto").focus();
    await page.keyboard.press("End");
    expect(await count()).toBe(0);
    // and the image itself never moves
    const t = await tile(page, "handheld").locator(".cc-cam-preview").evaluate((el) => getComputedStyle(el).transform);
    expect(["none", "matrix(1, 0, 0, 1, 0, 0)"]).toContain(t);
  });
});

// -------------------------------------------------------------------------------------------- end frame picker
test("end frame picker: the start photo and non-accepted photos are never listed; Esc returns focus; Remove drops it", async ({ page }) => {
  await openForm(page, FULL_CAPS);
  const choose = page.getByTestId("animate-end-choose");
  await choose.click();
  const dialog = page.getByTestId("end-picker");
  await expect(dialog).toBeVisible();
  const items = dialog.getByTestId("end-picker-item");
  await expect(items.first()).toBeVisible();
  const ids = await items.evaluateAll((els) => els.map((e) => e.getAttribute("data-id")));
  expect(ids).not.toContain(u.photoId);
  expect(ids).toContain(photo2);
  expect(ids.length, `only accepted photos: ${ids.join(",")}`).toBe(1);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(choose).toBeFocused();

  await choose.click();
  await dialog.getByTestId("end-picker-tab-generated").click();
  await dialog.locator(`[data-testid="end-picker-item"][data-id="${img.imageId}"]`).click();
  await expect(page.getByTestId("animate-end-thumb")).toBeVisible();
  await page.getByTestId("animate-end-change").click();
  await dialog.getByTestId("end-picker-tab-photos").click();
  await dialog.locator(`[data-testid="end-picker-item"][data-id="${photo2}"]`).click();
  const sent = await mockPost(page, 422, PROBLEM_422_CAMERA);
  await page.getByTestId("animate-submit").click();
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0].endFrame).toEqual({ kind: "character_photo", photoId: photo2 });
  await page.getByTestId("animate-end-remove").click();
  await expect(page.getByTestId("animate-end-choose")).toBeFocused();
  await page.getByTestId("animate-submit").click();
  await expect.poll(() => sent.length).toBe(2);
  expect(sent[1]).not.toHaveProperty("endFrame");
});

test("end frame picker from a generated start: the start image is never offered as the end", async ({ page }) => {
  await signIn(page.context(), u);
  await mockCaps(page, () => FULL_CAPS);
  await page.goto(`/videos/new?generationId=${img.generationId}&imageId=${img.imageId}`);
  await page.getByTestId("animate-end-choose").click();
  await page.getByTestId("end-picker-tab-generated").click();
  const list = page.getByTestId("end-picker-list");
  await expect(list.locator('[aria-busy="true"]')).toHaveCount(0);
  await expect(page.getByTestId("end-picker-empty").or(page.getByTestId("end-picker-item").first())).toBeVisible();
  const ids = await page.getByTestId("end-picker-item").evaluateAll((els) => els.map((e) => e.getAttribute("data-id")));
  expect(ids).not.toContain(img.imageId);
});

test("double click on Animate with an end frame sends one request and makes one row", async ({ page }) => {
  await openForm(page);
  await page.getByTestId("animate-end-choose").click();
  await page.getByTestId("end-picker-tab-generated").click();
  await page.locator(`[data-testid="end-picker-item"][data-id="${img.imageId}"]`).click();
  const posts: Request[] = [];
  page.on("request", (r) => {
    if (r.url().endsWith("/api/v1/videos") && r.method() === "POST") posts.push(r);
  });
  const before = (await hdb()`select count(*)::int as n from videos where user_id = ${u.userId}`)[0].n as number;
  await page.getByTestId("animate-submit").dblclick();
  await page.waitForURL(/\/videos\/[0-9a-f-]{36}$/);
  const id = page.url().split("/").pop()!;
  await parkJob(id);
  expect(posts.length).toBe(1);
  expect(((await hdb()`select count(*)::int as n from videos where user_id = ${u.userId}`)[0].n as number) - before).toBe(1);
  await cancel(u, id);
});

// --------------------------------------------------------------------------------------------- detail page
test("detail: camera badge, '-' intensity for static, a deleted end frame says so; axe clean", async ({ page }) => {
  await signIn(page.context(), u);
  const gone = await seedVideo(u, { status: "failed", settings: { v: 1, camera: "static", intensity: 70, end: { kind: "generation_image", imageId: crypto.randomUUID() } } });
  await page.goto(`/videos/${gone}`);
  await expect(page.getByTestId("video-camera")).toContainText("Static");
  await expect(page.getByTestId("video-end-frame")).toHaveAttribute("data-state", "deleted");
  await expect(page.getByTestId("video-end-frame")).toContainText("End frame deleted");
  const v = await seriousAxe(page);
  expect(v, fmtAxe(v)).toEqual([]);
  const live = await seedVideo(u, { status: "failed", settings: { v: 1, camera: "orbit_right", intensity: 80, end: { kind: "character_photo", photoId: photo2 } } });
  await page.goto(`/videos/${live}`);
  await expect(page.getByTestId("video-camera")).toContainText("Orbit right");
  await expect(page.getByTestId("video-end-frame")).toHaveAttribute("data-state", "ready");
  const v2 = await seriousAxe(page);
  expect(v2, fmtAxe(v2)).toEqual([]);
});

// -------------------------------------------------------------------------------------------------- axe
/**
 * Wait until a just-picked segmented tab has settled: it paints its own fill again once the thumb has arrived (a
 * timer in SegmentedControl; until then it is clear), and every finite CSS animation / transition has ended. axe
 * must never read a colour mid-fade.
 */
async function motionSettled(page: Page, picked: Locator) {
  await expect.poll(() => picked.evaluate((el) => getComputedStyle(el).backgroundColor), { timeout: 5000 }).not.toMatch(/^(transparent|rgba\(0, 0, 0, 0\))$/);
  await page.evaluate(() =>
    Promise.all(
      document
        .getAnimations()
        .filter((a) => a.effect?.getComputedTiming().iterations !== Infinity)
        .map((a) => a.finished.catch(() => undefined)),
    ),
  );
}

for (const theme of ["light", "dark"] as const) {
  test(`axe (${theme}, 1280x800): the form, the open picker, a legacy-engine form`, async ({ page, baseURL }) => {
    await setTheme(page.context(), baseURL!, theme);
    let caps: Caps = FULL_CAPS;
    await openForm(page, () => caps);
    let v = await seriousAxe(page);
    expect(v, `form\n${fmtAxe(v)}`).toEqual([]);
    await page.getByTestId("animate-end-choose").click();
    await page.getByTestId("end-picker-tab-generated").click();
    await expect(page.getByTestId("end-picker-tab-generated")).toHaveAttribute("aria-checked", "true");
    await expect(page.getByTestId("end-picker-tab-photos")).toHaveAttribute("aria-checked", "false");
    await expect(page.getByTestId("end-picker-item").first()).toBeVisible();
    await motionSettled(page, page.getByTestId("end-picker-tab-generated"));
    v = await seriousAxe(page);
    expect(v, `picker\n${fmtAxe(v)}`).toEqual([]);
    await page.keyboard.press("Escape");
    caps = LEGACY_CAPS;
    await page.reload();
    await expect(tiles(page)).toHaveCount(18);
    v = await seriousAxe(page);
    expect(v, `legacy form\n${fmtAxe(v)}`).toEqual([]);
    expect(await noHorizontalScroll(page)).toBe(true);
  });
}

test("1280x800: the picker fits the viewport, no sideways scroll, no camera label is clipped", async ({ page }) => {
  await openForm(page, FULL_CAPS);
  expect(await noHorizontalScroll(page)).toBe(true);
  const clipped = await page.getByTestId("animate-motion").getByRole("radio").evaluateAll((els) =>
    els.flatMap((el) => {
      const label = el.querySelector("span:last-child") as HTMLElement;
      return label && (label.scrollWidth > label.clientWidth + 1 || el.scrollWidth > el.clientWidth + 1) ? [el.getAttribute("data-camera")] : [];
    }),
  );
  expect(clipped).toEqual([]);
  await page.getByTestId("animate-end-choose").click();
  const box = (await page.getByRole("dialog").boundingBox())!;
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.y + box.height).toBeLessThanOrEqual(800);
  expect(box.x + box.width).toBeLessThanOrEqual(1280);
});

// -------------------------------------------------------------------------------------------------- phone
test.describe("phone 390x844", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("no sideways scroll (form, picker, legacy form); 44 px targets; dialog fits; tap works; Animate reachable", async ({ page, baseURL }) => {
    let caps: Caps = FULL_CAPS;
    await openForm(page, () => caps);
    expect(await noHorizontalScroll(page)).toBe(true);
    const small = await tiles(page).evaluateAll((els) => els.flatMap((el) => {
      const r = el.getBoundingClientRect();
      return r.width < 44 || r.height < 44 ? [`${el.getAttribute("data-camera")} ${Math.round(r.width)}x${Math.round(r.height)}`] : [];
    }));
    expect(small).toEqual([]);
    await tile(page, "crane_down").tap();
    expect(await checkedCamera(page)).toBe("crane_down");
    await expect(page.getByTestId("animate-camera-hint")).toBeVisible();

    await page.getByTestId("animate-end-choose").tap();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    for (const t of ["photos", "generated"] as const) {
      await page.getByTestId(`end-picker-tab-${t}`).tap();
      await expect(page.getByTestId("end-picker-item").first()).toBeVisible();
      expect(await noHorizontalScroll(page), t).toBe(true);
      const box = (await dialog.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(390);
      expect(box.y + box.height).toBeLessThanOrEqual(844);
      const it = (await page.getByTestId("end-picker-item").first().boundingBox())!;
      expect(it.width).toBeGreaterThanOrEqual(44);
      expect(it.height).toBeGreaterThanOrEqual(44);
    }
    await page.locator(`[data-testid="end-picker-item"][data-id="${img.imageId}"]`).tap();
    await expect(page.getByTestId("animate-end-thumb")).toBeVisible();
    const [s, e] = [await page.getByTestId("animate-source").boundingBox(), await page.getByTestId("animate-end-thumb").boundingBox()];
    expect(Math.abs(s!.y - e!.y), "start and end side by side").toBeLessThan(20);
    for (const b of ["animate-end-change", "animate-end-remove"]) {
      const bb = (await page.getByTestId(b).boundingBox())!;
      expect(bb.height, `${b} touch target`).toBeGreaterThanOrEqual(24);
    }
    const submit = page.getByTestId("animate-submit");
    await submit.scrollIntoViewIfNeeded();
    await expect(submit).toBeVisible();
    await expect(submit).toBeEnabled();
    const v = await seriousAxe(page);
    expect(v, fmtAxe(v)).toEqual([]);

    caps = LEGACY_CAPS;
    await page.reload();
    await expect(tiles(page)).toHaveCount(18);
    expect(await noHorizontalScroll(page)).toBe(true);
    await setTheme(page.context(), baseURL!, "dark");
    await page.reload();
    await expect(tiles(page)).toHaveCount(18);
    const v2 = await seriousAxe(page);
    expect(v2, `legacy dark phone\n${fmtAxe(v2)}`).toEqual([]);
  });
});

