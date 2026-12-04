/** Vite inlines `?raw` imports as the file's text; the runbook-anchor test reads the README so. */
declare module '*?raw' {
  const content: string;
  export default content;
}
