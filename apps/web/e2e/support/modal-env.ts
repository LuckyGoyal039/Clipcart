/** Shared by playwright.modal.config.ts and e2e/modal: the fake wake server and the modal-mode web server. */
export const MODAL_PORT = Number(process.env.E2E_MODAL_PORT ?? 3101);
export const WAKE_PORT = Number(process.env.E2E_FAKE_WAKE_PORT ?? 3199);
export const MODAL_BASE = `http://localhost:${MODAL_PORT}`;
export const WAKE_URL = `http://127.0.0.1:${WAKE_PORT}/wake`;
// Fixed 40-char test token: only ever sent to the fake server on loopback.
export const WAKE_TOKEN = "e2e-fake-wake-token-0123456789abcdefghij";
