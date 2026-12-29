/**
 * The copy one draft problem renders, in the language the app is showing.
 *
 * The map is exhaustive over `TriggerProblem`, so a new rule cannot reach the
 * form without copy; the form looks a problem up by its own value.
 */

import { i18n } from '@/i18n';
import { LTR_ISOLATE_CLOSE, LTR_ISOLATE_OPEN } from '@/lib/bidi';

import { type TriggerProblem } from './trigger-draft';

const PROBLEM_KEYS = {
  required: 'cloudAgent.triggers.problems.nameRequired',
  tooShort: 'cloudAgent.triggers.problems.nameTooShort',
  tooLong: 'cloudAgent.triggers.problems.nameTooLong',
  characters: 'cloudAgent.triggers.problems.nameCharacters',
  reserved: 'cloudAgent.triggers.problems.nameReserved',
  cronRequired: 'cloudAgent.triggers.problems.cronRequired',
  chatIdRequired: 'cloudAgent.triggers.problems.chatIdRequired',
  chatIdInvalid: 'cloudAgent.triggers.problems.chatIdInvalid',
  repositoryRequired: 'cloudAgent.triggers.problems.repositoryRequired',
  runAsCreatorRequired: 'cloudAgent.triggers.problems.runAsCreatorRequired',
  agentRequired: 'cloudAgent.triggers.problems.agentRequired',
  agentInvalid: 'cloudAgent.triggers.problems.agentInvalid',
  modelRequired: 'cloudAgent.triggers.problems.modelRequired',
  promptRequired: 'cloudAgent.triggers.problems.promptRequired',
  bodySchemaInvalid: 'cloudAgent.triggers.problems.bodySchemaInvalid',
  webhookAuthRequired: 'cloudAgent.triggers.problems.webhookAuthRequired',
  authHeaderRequired: 'cloudAgent.triggers.problems.authHeaderRequired',
  authSecretRequired: 'cloudAgent.triggers.problems.authSecretRequired',
  authSecretTooShort: 'cloudAgent.triggers.problems.authSecretTooShort',
} satisfies Record<TriggerProblem, string>;

export function triggerProblemMessage(problem: TriggerProblem): string {
  return i18n.t(PROBLEM_KEYS[problem]);
}

/** The message for a problem a field may not have, or `undefined` when it has none. */
export function triggerProblemText(problem: TriggerProblem | undefined): string | undefined {
  return problem === undefined ? undefined : triggerProblemMessage(problem);
}

/**
 * Keeps a literal path or identifier inside inline help copy as one
 * left-to-right run, even when a catalog translation carries it plain. The
 * isolates are idempotent, so copy that already ships them is left untouched.
 */
export function isolateInlineLtrRuns(text: string, runs: readonly string[]): string {
  let result = text;
  for (const run of runs) {
    if (run.length > 0) {
      const wrapped = `${LTR_ISOLATE_OPEN}${run}${LTR_ISOLATE_CLOSE}`;
      if (!result.includes(wrapped)) {
        result = result.replaceAll(run, wrapped);
      }
    }
  }
  return result;
}
