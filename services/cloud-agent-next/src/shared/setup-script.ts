import { z } from 'zod';

/** Per-command setup timeout used by the wrapper and advertised to the setup agent. */
export const SETUP_COMMAND_INACTIVITY_TIMEOUT_MS = 5 * 60_000;
export const SETUP_COMMAND_HARD_TIMEOUT_MS = 8 * 60_000;

// Wrapper builds only include src/shared and standalone wrapper dependencies.
// Keep these wire limits aligned with worker-utils/setup-script.
export const SETUP_SCRIPT_LIMITS = {
  MAX_SCRIPTS: 20,
  MAX_LENGTH: 16_000,
  COMMAND_INACTIVITY_TIMEOUT_MS: SETUP_COMMAND_INACTIVITY_TIMEOUT_MS,
  COMMAND_HARD_TIMEOUT_MS: SETUP_COMMAND_HARD_TIMEOUT_MS,
} as const;

export const setupScriptSchema = z.string().max(SETUP_SCRIPT_LIMITS.MAX_LENGTH);
export const setupCommandsSchema = z.array(setupScriptSchema).max(SETUP_SCRIPT_LIMITS.MAX_SCRIPTS);

export const environmentSetupCommandCountSchema = z
  .number()
  .int()
  .nonnegative()
  .max(SETUP_SCRIPT_LIMITS.MAX_SCRIPTS);
