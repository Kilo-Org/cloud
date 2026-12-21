/*
 * Ambient declarations for the pieces of WXT's generated `.wxt/types` that the
 * extension references directly. A checkout whose install skipped lifecycle
 * scripts has no `.wxt/types`, so without these `tsc --noEmit` fails before it
 * reads any source. When WXT does generate its types, the duplicate module
 * re-exports and global declaration below merge with them.
 */
declare module '#imports' {
  export { browser } from 'wxt/browser';
  export { storage } from 'wxt/utils/storage';
}

// eslint-disable-next-line typescript/consistent-type-imports -- stays a global script so it merges with WXT's generated ambient declaration
declare const defineBackground: typeof import('wxt/utils/define-background').defineBackground;
