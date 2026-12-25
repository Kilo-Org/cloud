/** Vite inlines `?raw` imports as the file's text; the parity test reads wrangler.jsonc so. */
declare module '*?raw' {
  const content: string;
  export default content;
}
