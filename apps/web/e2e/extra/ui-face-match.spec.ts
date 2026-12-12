/**
 * Face match page: pick two photos, tick consent, compare, see the % and the band, try another pair. No worker runs
 * in CI, so a fake worker finishes the face_compare job over SQL with a fixed score (as FaceCompareRepo.finish does:
 * the job and its row in one transaction).
 */
import { expect, test, type Page } from "@playwright/test";
import { deleteTestUsers } from "../support/cleanup";
import { FIXTURE, signUp } from "../support/flow";
import { userIdByEmail } from "../support/seed";
import { PAGE_LOAD, h2Email, withSql } from "./ui-support";

const email = h2Email("fm");

test.afterAll(async () => {
  await deleteTestUsers([email]);
});

/** Waits for the user's waiting face_compare job, then finishes it and its row. Returns the compare id. */
async function fakeWorker(userId: string, out: { score: number | null; faceA: boolean; faceB: boolean }): Promise<string> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const id = await withSql(async (sql) =>
      sql.begin(async (tx) => {
        const [job] = await tx<{ id: string }[]>`
          select id from jobs where type = 'face_compare' and status = 'waiting' and payload->>'userId' = ${userId}
          order by created_at for update skip locked limit 1`;
        if (!job) return null;
        await tx`update jobs set status = 'done', finished_at = now(), result = ${tx.json(out)} where id = ${job.id}`;
        await tx`update face_compares set status = 'done', score = ${out.score}, face_a = ${out.faceA}, face_b = ${out.faceB},
                 finished_at = now() where id = ${job.id}`;
        return job.id;
      }),
    );
    if (id) return id;
    if (Date.now() > deadline) throw new Error("no face_compare job appeared");
    await new Promise((r) => setTimeout(r, 300));
  }
}

async function pickBoth(page: Page) {
  await page.getByTestId("face-match-input-a").setInputFiles(FIXTURE);
  await page.getByTestId("face-match-input-b").setInputFiles(FIXTURE);
  await expect(page.getByTestId("face-match-preview-a")).toBeVisible();
  await expect(page.getByTestId("face-match-preview-b")).toBeVisible();
}

test("compare two photos, read the score, try another pair (and the no-face case)", async ({ page }) => {
  test.setTimeout(180_000);
  await signUp(page, email);
  const userId = await userIdByEmail(email);

  await page.goto("/face-match");
  await expect(page.getByRole("heading", { name: "How alike are these two faces?" })).toBeVisible({ timeout: PAGE_LOAD });
  const compare = page.getByTestId("face-match-compare");
  await expect(compare).toBeDisabled();

  await pickBoth(page);
  await expect(compare).toBeDisabled(); // consent is required
  await page.getByTestId("face-match-consent").check();
  await expect(compare).toBeEnabled();

  const started = page.waitForResponse((r) => r.url().endsWith("/api/v1/face-compares") && r.request().method() === "POST");
  await compare.click();
  expect((await started).status()).toBe(202);
  await expect(page.getByTestId("face-match-status")).toBeVisible();

  await fakeWorker(userId, { score: 0.62, faceA: true, faceB: true });
  const result = page.getByTestId("face-match-result");
  await expect(result).toHaveAttribute("data-status", "done");
  await expect(page.getByTestId("face-match-percent")).toHaveText("62%");
  await expect(page.getByTestId("face-match-band")).toContainText("Strong match");
  await expect(page.getByTestId("face-match-explain")).toHaveText("A face-recognition model reads these two faces as the same person.");

  await page.getByTestId("face-match-reset").click();
  await expect(page.getByTestId("face-match-form")).toBeVisible();
  await expect(page.getByTestId("face-match-consent")).not.toBeChecked();
  await expect(compare).toBeDisabled();

  // Second round: no face in photo B.
  await pickBoth(page);
  await page.getByTestId("face-match-consent").check();
  await compare.click();
  await fakeWorker(userId, { score: null, faceA: true, faceB: false });
  await expect(result).toHaveAttribute("data-status", "done");
  await expect(page.getByTestId("face-match-percent")).toHaveText("–");
  await expect(page.getByTestId("face-match-band")).toContainText("No face found");
  await expect(page.getByTestId("face-match-explain")).toHaveText("We could not find a clear face in photo B, so there is nothing to compare.");
});
