/** Vite's `?raw` suffix (Storybook token pages read the token CSS as text). */
declare module "*.css?raw" {
  const css: string;
  export default css;
}
