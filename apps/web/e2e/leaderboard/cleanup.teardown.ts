import { test as teardown } from "@playwright/test";
import { deleteBenchRuns } from "../support/bench-seed";

teardown("remove the throwaway bench runs", async () => {
  await deleteBenchRuns();
});
