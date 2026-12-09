// Vite asset URL imports used by the offline Storybook fixtures (src/components/video/__fixtures__).
// The clip is VP9 WebM, not mp4: Playwright's bundled Chromium (Storybook tests) has no H.264 decoder, so an mp4
// fires the <video> error event there. The product always serves H.264 mp4.
declare module "*.webm?url" {
  const src: string;
  export default src;
}
