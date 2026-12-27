/**
 * The UI contract (fast gate, `pnpm test:contract`): the roles and native controls that the e2e suites
 * and assistive tech rely on, as one executable snapshot. If a redesign changes one of these, this spec
 * fails first, in about a minute, before the slow suites run.
 *
 * Everything is seeded in the DB (support/seed.ts) for one e2e-contract-*@test.clipcart.local user,
 * deleted by exact email afterwards. Nothing is queued and no worker is involved.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { deleteTestUsers, testEmail } from "./support/cleanup";
import { signUp } from "./support/flow";
import { addReferencePhoto, seedGeneration, userIdByEmail } from "./support/seed";
import { VOICES } from "../src/lib/voices";

test.describe.configure({ mode: "serial" });

const email = testEmail("contract-");
const STATE = path.join(os.tmpdir(), `clipcart-ui-contract-${process.pid}.json`);
const PAGE_LOAD = 60_000;
const MAX_SEED = Number.MAX_SAFE_INTEGER;

let charA = "";
let charB = "";
let genId = "";

test.use({ storageState: STATE });

test.beforeAll(async ({ browser, baseURL }) => {
  test.setTimeout(180_000);
  const ctx = await browser.newContext({ baseURL, storageState: undefined });
  const page = await ctx.newPage();
  await signUp(page, email);
  const userId = await userIdByEmail(email);
  for (const name of ["Contract Ada", "Contract Bea"]) {
    const res = await page.request.post("/api/v1/characters", { data: { name, consent: { accepted: true, version: "2026-12-v1" } } });
    expect(res.status()).toBe(201);
    const id = (await res.json()).id as string;
    await addReferencePhoto(userId, id);
    if (!charA) charA = id;
    else charB = id;
  }
  genId = (await seedGeneration(userId, charA, { numImages: 2, images: [{ position: 0, arcface: 0.62 }, { position: 1, arcface: 0.41 }] })).id;
  await ctx.storageState({ path: STATE });
  await ctx.close();
});

test.afterAll(async () => {
  await deleteTestUsers([email]);
  fs.rmSync(STATE, { force: true });
});

async function openStudio(page: Page) {
  await page.goto(`/characters/${charA}`);
  await expect(page.getByTestId("composer")).toBeVisible({ timeout: PAGE_LOAD });
  await expect(page.getByTestId("generation-card").first()).toBeVisible({ timeout: PAGE_LOAD });
}

test("composer: How many and Face method (under Advanced) are radio groups of native buttons with Enter/Space/arrow/Home/End keys; Layout is a native select", async ({ page }) => {
  await openStudio(page);
  await page.getByTestId("advanced-toggle").click();
  for (const name of ["Face method", "How many"]) {
    const group = page.getByRole("radiogroup", { name });
    await expect(group).toBeVisible();
    const radios = group.getByRole("radio");
    expect(await radios.count()).toBeGreaterThan(1);
    for (const tag of await radios.evaluateAll((els) => els.map((e) => e.tagName))) expect(tag).toBe("BUTTON");
    // One Tab stop per group.
    expect(await radios.evaluateAll((els) => els.filter((e) => e.getAttribute("tabindex") === "0").length)).toBe(1);
  }

  const counts = page.getByRole("radiogroup", { name: "How many" }).getByRole("radio");
  await expect(counts).toHaveCount(3); // 1, 2, 4
  await page.getByTestId("num-images-1").focus();
  await page.keyboard.press("ArrowRight");
  await expect(page.getByTestId("num-images-2")).toHaveAttribute("aria-checked", "true");
  await expect(page.getByTestId("num-images-2")).toBeFocused();
  await page.keyboard.press("End");
  await expect(page.getByTestId("num-images-4")).toBeFocused();
  await page.keyboard.press("ArrowRight"); // wraps
  await expect(page.getByTestId("num-images-1")).toHaveAttribute("aria-checked", "true");
  await page.keyboard.press("ArrowLeft"); // wraps back
  await page.keyboard.press("Home");
  await expect(page.getByTestId("num-images-1")).toBeFocused();
  await expect(counts.first()).toHaveAttribute("aria-checked", "true");

  // Layout: a native select with the five shapes.
  const layout = page.getByLabel("Layout", { exact: true });
  expect(await layout.evaluate((e) => e.tagName)).toBe("SELECT");
  await expect(layout.locator("option")).toHaveText(["Square", "Portrait", "Landscape", "Tall", "Wide"]);
  await layout.selectOption("Portrait");
  await expect(layout).toHaveValue("Portrait");

  // Enter and Space select an option reached without moving the selection (Face method has roving focus too).
  const methods = page.getByRole("radiogroup", { name: "Face method" }).getByRole("radio");
  await methods.nth(1).focus();
  await page.keyboard.press("Enter");
  await expect(methods.nth(1)).toHaveAttribute("aria-checked", "true");
  await methods.nth(2).focus();
  await page.keyboard.press("Space");
  await expect(methods.nth(2)).toHaveAttribute("aria-checked", "true");
  await page.keyboard.press("ArrowRight"); // wraps to Auto
  await expect(methods.nth(0)).toHaveAttribute("aria-checked", "true");
  await expect(methods.nth(0)).toBeFocused();
});

test("advanced: #identity is a range (off for prompt only), Width/Height are selects, seed-input flags a bad seed", async ({ page }) => {
  await openStudio(page);
  await page.getByTestId("advanced-toggle").click();
  const identity = page.locator("#identity");
  expect(await identity.evaluate((e) => (e as HTMLInputElement).type)).toBe("range");
  await expect(identity).toBeEnabled();
  await page.getByTestId("method-prompt_only").click();
  await expect(identity).toBeDisabled();
  await page.getByTestId("method-instantid").click();
  await expect(identity).toBeEnabled();

  for (const label of ["Width", "Height"]) {
    const select = page.getByLabel(label, { exact: true });
    expect(await select.evaluate((e) => e.tagName)).toBe("SELECT");
  }
  await page.getByLabel("Width", { exact: true }).selectOption("768");
  await expect(page.getByLabel("Width", { exact: true })).toHaveValue("768");

  // MAX_SEED is valid for one image; two images would pass it (seed + 1).
  await page.getByTestId("seed-input").fill(String(MAX_SEED));
  await page.getByTestId("num-images-2").click();
  await expect(page.getByTestId("seed-input")).toHaveClass(/border-bad/);
  await page.getByTestId("num-images-1").click();
  await expect(page.getByTestId("seed-input")).not.toHaveClass(/border-bad/);
});

test("/create: the Who's in it? picker keeps focus when arrows switch", async ({ page }) => {
  await page.goto(`/create?character=${charA}`);
  const picker = page.getByRole("radiogroup", { name: "Who's in it?" });
  await expect(picker).toBeVisible({ timeout: PAGE_LOAD });
  const radios = picker.getByRole("radio");
  await expect(radios).toHaveCount(3);
  await expect(radios.nth(0)).toHaveAttribute("data-testid", "who-photo");
  await expect(picker.getByTestId("who-nobody")).toHaveCount(0);
  await expect(picker.getByTestId("character-chip")).toHaveCount(2);
  const checked = picker.locator('[role="radio"][aria-checked="true"]');
  const onA = new RegExp(`character=${charA}`);
  await checked.focus();
  // An arrow moves to the neighbour and back; focus stays on the checked radio.
  await page.keyboard.press("ArrowRight");
  await expect(page).not.toHaveURL(onA);
  await expect(checked).toBeFocused();
  await page.keyboard.press("ArrowLeft");
  await expect(page).toHaveURL(onA);
  await expect(checked).toBeFocused();
  await page.keyboard.press("End");
  await expect(radios.last()).toHaveAttribute("aria-checked", "true");
  await expect(radios.last()).toBeFocused();
  await page.keyboard.press("Home");
  await expect(radios.first()).toHaveAttribute("aria-checked", "true");
  await expect(radios.first()).toBeFocused();
  await expect(page).toHaveURL(/who=photo/);
});

test("new character: consent is a checkbox input", async ({ page }) => {
  await page.goto("/characters/new");
  const consent = page.getByTestId("consent-checkbox");
  await expect(consent).toBeAttached({ timeout: PAGE_LOAD });
  expect(await consent.evaluate((e) => `${e.tagName} ${(e as HTMLInputElement).type}`)).toBe("INPUT checkbox");
});

test("gallery: the Running and Done filters are pressed buttons", async ({ page }) => {
  await page.goto("/gallery");
  for (const name of ["Running", "Done"]) {
    const button = page.getByRole("button", { name, exact: true });
    await expect(button).toBeVisible({ timeout: PAGE_LOAD });
    await expect(button).toHaveAttribute("aria-pressed", /true|false/);
  }
  await page.getByRole("button", { name: "Done", exact: true }).click();
  await expect(page.getByRole("button", { name: "Done", exact: true })).toHaveAttribute("aria-pressed", "true");
});

test("gallery: Images | Videos is a radio switch; the video filters are pressed buttons", async ({ page }) => {
  await page.goto("/gallery");
  const kind = page.getByRole("radiogroup", { name: "Show" });
  await expect(kind).toBeVisible({ timeout: PAGE_LOAD });
  await expect(page.getByTestId("gallery-kind-images")).toHaveAttribute("aria-checked", "true");
  await page.getByTestId("gallery-kind-videos").click();
  await expect(page.getByTestId("gallery-kind-videos")).toHaveAttribute("aria-checked", "true");
  const filters = page.getByTestId("video-filter");
  await expect(filters).toBeVisible();
  for (const name of ["All", "Done", "Queued"]) await expect(filters.getByRole("button", { name, exact: true })).toHaveAttribute("aria-pressed", /true|false/);
  await expect(page.getByTestId("videos-empty")).toBeVisible({ timeout: PAGE_LOAD });
});

test("animate: the image and photo Animate links open a form of three radio groups (duration, camera, aspect) and a textarea", async ({ page }) => {
  await page.goto(`/generations/${genId}`);
  const link = page.getByTestId("animate-image");
  await expect(link).toHaveAttribute("href", new RegExp(`^/videos/new\\?generationId=${genId}&imageId=[0-9a-f-]{36}$`), { timeout: PAGE_LOAD });
  await page.goto(`/characters/${charA}`);
  await expect(page.getByTestId("photo-animate").first()).toHaveAttribute("href", new RegExp(`^/videos/new\\?characterId=${charA}&photoId=`), { timeout: PAGE_LOAD });
  await page.goto(`/generations/${genId}`);
  await page.getByTestId("animate-image").click();
  await expect(page.getByTestId("animate-form")).toBeVisible({ timeout: PAGE_LOAD });
  for (const name of ["Duration", "Camera", "Aspect"]) {
    const radios = page.getByRole("radiogroup", { name }).getByRole("radio");
    for (const tag of await radios.evaluateAll((els) => els.map((e) => e.tagName))) expect(tag).toBe("BUTTON");
    expect(await radios.evaluateAll((els) => els.filter((e) => e.getAttribute("tabindex") === "0").length)).toBe(1);
  }
  expect(await page.getByTestId("animate-prompt").evaluate((e) => e.tagName)).toBe("TEXTAREA");
  await expect(page.getByTestId("animate-prompt")).not.toHaveValue("");
});

test("talk (V4): the image and photo Make it talk links open a form with a script box, voice radios and an aspect group", async ({ page }) => {
  // Needs a server with TALKING_ENABLED=true (unset = off: the links are hidden and the page explains it).
  await page.goto(`/generations/${genId}`);
  await expect(page.getByTestId("talk-image")).toHaveAttribute("href", new RegExp(`^/videos/talk\\?generationId=${genId}&imageId=[0-9a-f-]{36}$`), { timeout: PAGE_LOAD });
  await page.goto(`/characters/${charA}`);
  await expect(page.getByTestId("photo-talk").first()).toHaveAttribute("href", new RegExp(`^/videos/talk\\?characterId=${charA}&photoId=`), { timeout: PAGE_LOAD });
  await expect(page.getByTestId("photo-talk").first()).toHaveAccessibleName("Make this photo talk");
  await page.goto(`/generations/${genId}`);
  await page.getByTestId("talk-image").click();
  await expect(page.getByTestId("talk-form")).toBeVisible({ timeout: PAGE_LOAD });
  const script = page.getByTestId("talk-script");
  expect(await script.evaluate((e) => e.tagName)).toBe("TEXTAREA");
  await expect(script).toHaveAttribute("dir", "auto");
  await expect(script).not.toHaveAttribute("maxlength");
  const voices = page.getByRole("group", { name: "Voice" }).getByRole("radio");
  // One native radio per voice in the catalogue (V4's two, widened for story scripts; the picker lists them all).
  expect(await voices.evaluateAll((els) => els.map((e) => (e as HTMLInputElement).type))).toEqual(VOICES.map(() => "radio"));
  await expect(page.getByRole("group", { name: "Voice" }).getByRole("radio", { checked: true })).toHaveCount(1);
  const aspect = page.getByRole("radiogroup", { name: "Aspect" }).getByRole("radio");
  expect(await aspect.evaluateAll((els) => els.filter((e) => e.getAttribute("tabindex") === "0").length)).toBe(1);
  await expect(page.getByTestId("talk-submit")).toBeDisabled();
});

test("delete asks in an alertdialog with the exact message; Cancel keeps the generation", async ({ page }) => {
  await openStudio(page);
  const card = page.locator(`[data-testid="generation-card"][data-generation-id="${genId}"]`);
  const trigger = card.getByRole("button", { name: "Delete", exact: true });
  await trigger.click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("heading")).toHaveText("Delete this generation and its 2 images?");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await expect(card).toBeVisible();
});

test("theme switches name the theme they switch to (public toggle and the avatar menu)", async ({ page, browser, baseURL }) => {
  // Signed out (a signed-in visit to /sign-in goes to the app): the public pages' sun/moon button.
  const ctx = await browser.newContext({ baseURL, storageState: { cookies: [], origins: [] } });
  const pub = await ctx.newPage();
  await pub.goto("/sign-in");
  const toggle = pub.getByTestId("theme-toggle").first();
  await expect(toggle).toHaveAttribute("aria-label", /^Switch to (dark|light) theme$/, { timeout: PAGE_LOAD });
  const before = await toggle.getAttribute("aria-label");
  await toggle.click();
  await expect(toggle).not.toHaveAttribute("aria-label", before!);
  await expect(toggle).toHaveAttribute("aria-label", /^Switch to (dark|light) theme$/);
  await ctx.close();

  // Signed in: the theme item in the avatar menu.
  await page.goto("/home");
  const avatar = page.getByTestId("user-menu");
  await avatar.click();
  const item = page.getByTestId("user-menu-theme");
  await expect(item).toHaveAccessibleName(/^Switch to (dark|light) theme$/, { timeout: PAGE_LOAD });
  const was = (await item.textContent())!.trim();
  await item.click();
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(avatar).toBeFocused();
  await avatar.click();
  await expect(item).toHaveAccessibleName(/^Switch to (dark|light) theme$/);
  await expect(item).not.toHaveAccessibleName(was);
});
