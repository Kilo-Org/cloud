import type { Ghostty } from 'ghostty-web';

export const GHOSTTY_WASM_URL = '/cloud-agent/ghostty/0.4.0-next.21.g640db46/ghostty-vt.wasm';

let loading: Promise<Ghostty> | undefined;

export function loadGhostty(GhosttyClass: typeof Ghostty): Promise<Ghostty> {
  loading ??= GhosttyClass.load(GHOSTTY_WASM_URL).catch((error: unknown) => {
    loading = undefined;
    throw error;
  });
  return loading;
}
