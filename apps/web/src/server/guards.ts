/** App-level cost guards (design §8). The kill switch and allowlist come from env. */
export const MAX_ACTIVE_GENERATIONS = 3; // queued + running per user
