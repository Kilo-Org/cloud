import type { Ghostty } from 'ghostty-web';
import packageJson from '../../../package.json';

const ghosttyWebVersion = packageJson.dependencies['ghostty-web'];

export const GHOSTTY_WASM_URL = `/cloud-agent/ghostty/${ghosttyWebVersion}/ghostty-vt.wasm`;

let loading: Promise<Ghostty> | undefined;

export function loadGhostty(GhosttyClass: typeof Ghostty): Promise<Ghostty> {
  loading ??= GhosttyClass.load(GHOSTTY_WASM_URL).catch((error: unknown) => {
    loading = undefined;
    throw error;
  });
  return loading;
}
