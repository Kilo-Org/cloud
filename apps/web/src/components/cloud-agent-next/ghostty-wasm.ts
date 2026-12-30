import type { Ghostty } from 'ghostty-web';
import { GHOSTTY_WEB_VERSION } from './ghostty-version.generated';

export const GHOSTTY_WASM_URL = `/cloud-agent/ghostty/${GHOSTTY_WEB_VERSION}/ghostty-vt.wasm`;

let loading: Promise<Ghostty> | undefined;

export function loadGhostty(GhosttyClass: typeof Ghostty): Promise<Ghostty> {
  loading ??= GhosttyClass.load(GHOSTTY_WASM_URL).catch((error: unknown) => {
    loading = undefined;
    throw error;
  });
  return loading;
}
