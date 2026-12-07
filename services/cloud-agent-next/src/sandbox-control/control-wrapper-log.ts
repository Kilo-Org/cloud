import { CONTROL_WRAPPER_LOG_PATH } from '../shared/runtime-distribution.js';

/**
 * The single owner of which paths a control-wrapper log reader may open. New
 * sandboxes write the current path; sandboxes started before the change still
 * carry `/tmp` in their launch environment, so a reader tries the current path
 * first and then exactly this legacy path.
 */
export const LEGACY_CONTROL_WRAPPER_LOG_PATH = '/tmp/kilocode-control-wrapper.log';

export const CONTROL_WRAPPER_LOG_READ_PATHS = [
  CONTROL_WRAPPER_LOG_PATH,
  LEGACY_CONTROL_WRAPPER_LOG_PATH,
] as const;

export async function readControlWrapperLog(
  read: (path: string) => Promise<string>
): Promise<string> {
  let sawValue = false;
  let lastError: unknown;
  for (const path of CONTROL_WRAPPER_LOG_READ_PATHS) {
    try {
      const text = await read(path);
      sawValue = true;
      if (text.length > 0) return text;
    } catch (error) {
      lastError = error;
    }
  }
  if (!sawValue) throw lastError;
  return '';
}
