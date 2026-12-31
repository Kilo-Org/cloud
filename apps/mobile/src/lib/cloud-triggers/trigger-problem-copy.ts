/**
 * The copy one draft problem renders, in the language the app is showing.
 *
 * The map is exhaustive over `TriggerProblem`, so a new rule cannot reach the
 * form without copy; the form looks a problem up by its own value.
 */

import { i18n } from '@/i18n';
import { LTR_ISOLATE_CLOSE, LTR_ISOLATE_OPEN } from '@/lib/bidi';

import { type TriggerProblem } from './trigger-draft';

/** LRI, RLI and FSI all open an isolate that PDI (`LTR_ISOLATE_CLOSE`) closes. */
const ISOLATE_OPENERS = new Set(['\u2066', '\u2067', '\u2068']);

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

/** Wraps each occurrence of `run` that is not already inside an isolate. */
function isolateUnwrappedRun(text: string, run: string): string {
  let result = '';
  let depth = 0;
  let index = 0;
  while (index < text.length) {
    if (depth === 0 && text.startsWith(run, index)) {
      result += `${LTR_ISOLATE_OPEN}${run}${LTR_ISOLATE_CLOSE}`;
      index += run.length;
    } else {
      const char = text.charAt(index);
      if (ISOLATE_OPENERS.has(char)) {
        depth += 1;
      } else if (char === LTR_ISOLATE_CLOSE && depth > 0) {
        depth -= 1;
      }
      result += char;
      index += 1;
    }
  }
  return result;
}

/**
 * Keeps a literal path or identifier inside inline help copy as one
 * left-to-right run, even when a catalog translation carries it plain. Only
 * occurrences outside existing isolates are wrapped, so already-isolated copy
 * is left untouched and a larger isolate stays intact.
 */
export function isolateInlineLtrRuns(text: string, runs: readonly string[]): string {
  let result = text;
  for (const run of runs) {
    if (run.length > 0) {
      result = isolateUnwrappedRun(result, run);
    }
  }
  return result;
}
