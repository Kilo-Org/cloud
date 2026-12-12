import type {
  CallbackTarget,
  CloudAgentPrepareSessionInput,
} from '@kilocode/worker-utils/cloud-agent-next-client';
import type { SessionInput } from './types';

/**
 * The one projection from a review's session input onto the prepare request.
 * Everything the producer set on the session (including the organization's
 * `sandboxAllocation`) is forwarded unchanged; only the prompt, the attached
 * skills, the trusted origin and the callback target come from this attempt.
 */
export function buildPrepareSessionInput(input: {
  sessionInput: SessionInput;
  /** The prompt this attempt sends, with any skill cue prepended. */
  prompt: string;
  runtimeSkills?: CloudAgentPrepareSessionInput['runtimeSkills'];
  callbackTarget: CallbackTarget;
}): CloudAgentPrepareSessionInput {
  // Caller-supplied skills and prompt never pass through: only this attempt's
  // trusted skill attachment and its rendered prompt are authoritative. The
  // request body can carry `runtimeSkills` even though the stored session input
  // does not declare it, so read it through a widened view.
  const {
    prompt: _prompt,
    runtimeSkills: _runtimeSkills,
    ...sessionInput
  } = input.sessionInput as SessionInput & { runtimeSkills?: unknown };
  return {
    ...sessionInput,
    prompt: input.prompt,
    ...(input.runtimeSkills === undefined ? {} : { runtimeSkills: input.runtimeSkills }),
    createdOnPlatform: 'code-review' as const,
    callbackTarget: input.callbackTarget,
  };
}
