import type { ModelRequest } from './model.js';
import { type Session, sinceSummary } from './session.js';
import { definitionsOf } from './tool.js';
import type { Wiring } from './wiring.js';

/** Builds the cached-prefix request shared by a session's questions and summaries. */
export const sessionRequest = (
  wiring: Wiring,
  session: Session,
  options: { maxTokens: number; offerTools?: boolean; instruction?: string }
): ModelRequest => {
  const turns = sinceSummary(session.turns);
  const prompt = wiring.assembler.assemble({ system: wiring.system, turns });
  const tools = options.offerTools === false ? [] : definitionsOf(wiring.tools, wiring.inlineFor);
  return {
    prompt:
      options.instruction === undefined
        ? prompt
        : {
            ...prompt,
            messages: [
              ...prompt.messages,
              { role: 'user', parts: [{ kind: 'text', text: options.instruction }], cache: false },
            ],
          },
    model: wiring.model,
    maxTokens: options.maxTokens,
    ...(wiring.effort === undefined ? {} : { effort: wiring.effort }),
    cacheKey: wiring.id,
    ...(tools.length === 0 ? {} : { tools }),
  };
};
