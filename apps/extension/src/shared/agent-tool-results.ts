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

const MAX_CONCURRENT_READ_ONLY_TOOL_CALLS = 4;

// eslint-disable-next-line max-params -- positional signal and read-only classifier keep existing callers unchanged.
export const runToolCalls = <ToolCall extends ToolCallEvent>(
  toolCalls: ToolCall[],
  executeToolCall: (toolCall: ToolCall) => Promise<EvalTabResult>,
  signal?: AbortSignal,
  isReadOnlyToolCall: (toolCall: ToolCall) => boolean = () => false
): Promise<ToolResultEvent[]> => {
  const results: (ToolResultEvent | undefined)[] = Array.from({ length: toolCalls.length });
  // An aborted call ends the batch without a result for itself; calls that already completed keep theirs and no later call starts.
  let stopped = false;
  const shouldStop = (): boolean => stopped || signal?.aborted === true;

  const executeAt = async (index: number): Promise<void> => {
    const toolCall = toolCalls[index];

    // Stop before each call so pressing Stop mid-batch doesn't run later (side-effecting) tools.
    if (toolCall === undefined || shouldStop()) {
      return;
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
          stopped = true;
          // oxlint-disable-next-line unicorn/no-useless-undefined -- the interrupted call has no result; the caller answers it as unanswered.
          return undefined;
        }
        return {
          error: `${toolCall.name} failed: ${error instanceof Error ? error.message : String(error)}`,
          ok: false as const,
        };
      }
    );

    if (result !== undefined) {
      results[index] = toToolResultEvent(toolCall, result);
    }
  };

  const runReadOnlyRun = async (indices: number[]): Promise<void> => {
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < indices.length && !shouldStop()) {
        const index = indices[next];

        if (index === undefined) {
          return;
        }

        next += 1;
        // eslint-disable-next-line no-await-in-loop -- each worker settles one call before taking the next in the bounded pool.
        await executeAt(index);
      }
    };
    const workerCount = Math.min(MAX_CONCURRENT_READ_ONLY_TOOL_CALLS, indices.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
  };

  const run = async (): Promise<ToolResultEvent[]> => {
    let index = 0;

    while (index < toolCalls.length && !shouldStop()) {
      const toolCall = toolCalls[index];

      if (toolCall === undefined) {
        break;
      }

      if (isReadOnlyToolCall(toolCall)) {
        const indices: number[] = [];
        let cursor = index;

        while (cursor < toolCalls.length) {
          const candidate = toolCalls[cursor];

          if (candidate === undefined || !isReadOnlyToolCall(candidate)) {
            break;
          }

          indices.push(cursor);
          cursor += 1;
        }

        index = cursor;
        // eslint-disable-next-line no-await-in-loop -- each read-only run must finish before the next barrier starts.
        await runReadOnlyRun(indices);
      } else {
        // Mutating calls are strict barriers: they run alone and only after every earlier call settled.
        // eslint-disable-next-line no-await-in-loop -- mutating calls must settle before any later call starts.
        await executeAt(index);
        index += 1;
      }
    }

    return results.filter((result): result is ToolResultEvent => result !== undefined);
  };

  return run();
};
