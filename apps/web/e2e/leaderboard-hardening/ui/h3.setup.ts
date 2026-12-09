import { test as setup } from "@playwright/test";
import { seedH3 } from "./h3-seed";

setup("seed tester-3 bench runs", async () => {
  await seedH3();
});
