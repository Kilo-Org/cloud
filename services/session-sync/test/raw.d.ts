/** Vite inlines `?raw` imports as the file's text; the config test reads wrangler configs so. */
declare module '*?raw' {
  const content: string;
  export default content;
}
