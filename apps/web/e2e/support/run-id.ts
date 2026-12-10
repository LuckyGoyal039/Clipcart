/**
 * One id per Playwright run, written into every test-user email (`e2e-<suite>-<runId>-…@test.clipcart.local`).
 *
 * Several runs share the DEV database (GitHub Actions jobs, laptop sessions). A cleanup that is not given exact
 * emails deletes only the users of ITS run (`deleteTestUsers()`); other runs' leftovers go only through the
 * age-based sweep (`e2e/cleanup.ts --older-than-hours N`), so no run ever deletes another run's live users.
 *
 * The id is `E2E_RUN_ID` when set (CI sets one per job), otherwise a random one. Every playwright config imports
 * this file, so the main process sets the variable before it starts the workers, which inherit it.
 */
const fromEnv = (process.env.E2E_RUN_ID ?? "").toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 20);

export const RUN_ID: string = fromEnv || `l${Date.now().toString(36)}${Math.floor(Math.random() * 36 ** 3).toString(36)}`;
process.env.E2E_RUN_ID = RUN_ID;

/** SQL LIKE for this run's test users. RUN_ID is [a-z0-9] only, so it holds no LIKE wildcard. */
export const RUN_EMAIL_LIKE = `e2e-%-${RUN_ID}-%@test.clipcart.local`;
