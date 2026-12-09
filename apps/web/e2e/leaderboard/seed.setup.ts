import { test as setup } from "@playwright/test";
import { deleteBenchRuns, seedBenchRuns } from "../support/bench-seed";

setup("seed throwaway bench runs", async () => {
  await deleteBenchRuns(); // leftovers of an interrupted run
  await seedBenchRuns();
});
