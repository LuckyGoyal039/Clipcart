/**
 * The calibration gate's limit on the width of tau's 95 % interval (python calibrate.MAX_TAU_CI_WIDTH).
 * A constant here, never read from the summary, so a summary cannot move the bar it is judged by.
 * Kept out of schema.ts so client components (view.ts) can use it without pulling zod into the browser.
 */
export const GATE_MAX_TAU_CI_WIDTH = 0.08;
