/** Vite inlines `?raw` imports as the file's text; the canary parity test reads repo config so. */
declare module '*?raw' {
  const content: string;
  export default content;
}
