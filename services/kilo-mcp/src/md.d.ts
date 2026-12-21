/**
 * `.md` imports are text at the Worker edge (wrangler Text rule) and raw
 * strings under Vitest (see the `raw-text` plugin in vitest.config.ts).
 */
declare module '*.md' {
  const content: string;
  export default content;
}
