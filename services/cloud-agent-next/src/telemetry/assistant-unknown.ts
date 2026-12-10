import type { CloudAgentProviderOwnership } from '@kilocode/worker-utils/cloud-agent-failure';
import type { AssistantUnknownSubtype } from '../shared/assistant-unknown-subtype.js';

export const ASSISTANT_UNKNOWN_SUBTYPE_LOG_TAG = 'cloud_agent_assistant_unknown_subtype';

/** The settled message's role in its session, or both when one batch carried each. */
export type AssistantUnknownRole = 'initial' | 'follow_up' | 'mixed';

/** `code-review` is the trusted allocation origin; every other origin is `other`. */
export type AssistantUnknownOrigin = 'code-review' | 'other';

/**
 * One diagnostic for a settlement batch that failed with `assistant_unknown`.
 * It names the native runtime events behind the fallback and their ownership, so
 * the closed subtype split is countable from one log stream. The emitted record
 * holds no identifier: the batch's session and message IDs stay out of it.
 */
export function assistantUnknownSubtypeRecord(input: {
  affectedTurns: number;
  subtype: AssistantUnknownSubtype;
  role: AssistantUnknownRole;
  origin: AssistantUnknownOrigin;
  providerOwnership: CloudAgentProviderOwnership;
  now?: Date;
}) {
  return {
    message: 'Cloud Agent assistant unknown subtype',
    level: 'warn' as const,
    time: (input.now ?? new Date()).toISOString(),
    logTag: ASSISTANT_UNKNOWN_SUBTYPE_LOG_TAG,
    subtype: input.subtype,
    role: input.role,
    origin: input.origin,
    providerOwnership: input.providerOwnership,
    affectedTurns: input.affectedTurns,
  };
}
