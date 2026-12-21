import { createToolResult } from './agent-conversation';
import type { AgentConversationEvent } from './agent-conversation';
import type { EvalTabResult } from './tab-debugger';

type ToolCallEvent = Extract<AgentConversationEvent, { readonly type: 'tool-call' }>;
type ToolResultEvent = Extract<AgentConversationEvent, { readonly type: 'tool-result' }>;

const toToolResultEvent = (toolCall: ToolCallEvent, result: EvalTabResult): ToolResultEvent =>
  result.ok
    ? createToolResult({
        ok: true,
        toolCallId: toolCall.id,
        value: result.value,
      })
    : createToolResult({
        error: result.error,
        ok: false,
        toolCallId: toolCall.id,
      });

export const runToolCalls = <ToolCall extends ToolCallEvent>(
  toolCalls: ToolCall[],
  executeToolCall: (toolCall: ToolCall) => Promise<EvalTabResult>,
  signal?: AbortSignal
): Promise<ToolResultEvent[]> => {
  const runNext = async (index: number, results: ToolResultEvent[]): Promise<ToolResultEvent[]> => {
    const toolCall = toolCalls[index];

    // Stop before each call so pressing Stop mid-batch doesn't run later (side-effecting) tools.
    if (toolCall === undefined || signal?.aborted === true) {
      return results;
    }

    /*
     * A tool that throws must still produce an error tool-result: providers
     * require a result for every call, and the model needs the failure text to
     * react. An abort ends the batch without a result for the call it
     * interrupted, but the calls that already ran keep theirs.
     */
    const result: EvalTabResult | undefined = await executeToolCall(toolCall).catch(
      (error: unknown) => {
        if (
          (error instanceof Error || error instanceof DOMException) &&
          error.name === 'AbortError'
        ) {
          // oxlint-disable-next-line unicorn/no-useless-undefined -- the interrupted call has no result; the caller answers it as unanswered.
          return undefined;
        }
        return {
          error: `${toolCall.name} failed: ${error instanceof Error ? error.message : String(error)}`,
          ok: false as const,
        };
      }
    );

    return result === undefined
      ? results
      : runNext(index + 1, [...results, toToolResultEvent(toolCall, result)]);
  };

  return runNext(0, []);
};
